import type { ScopedTransactionExecutor } from '@app/core-runtime';
import type { Product } from '@app/merchandise-storefront-contracts/merchandise-model';
import { and, inArray, sql } from 'drizzle-orm';
import { DateTime, Effect } from 'effect';

import type { MerchandiseCommand, SourceNotApplied } from '../../shared/actions/apply-command.ts';
import { sourcePriceObservations } from '../database/schema.ts';
import { whereScope } from './merchandise-store.ts';
import type { MerchandiseReader, StoreScope } from './merchandise-store.ts';

type SourceCommand = Extract<MerchandiseCommand, { readonly _tag: 'UpsertSourceProduct' }>;
type SourceVariant = SourceCommand['variants'][number];

/** What the shop last took of one Catalog variant, null where it took nothing of the kind yet. */
export type TakenSourcePrice = Omit<typeof sourcePriceObservations.$inferSelect, 'legalEntityId' | 'tenantId'>;
export type TakenSourcePrices = ReadonlyMap<string, TakenSourcePrice>;

/** The net price a linked row stores for a Catalog variant (0: none), or undefined when no row is linked to it. */
export type StoredSourcePrice = (catalogVariantId: string) => number | undefined;

export const storedSourcePriceIn =
  (products: readonly Product[]): StoredSourcePrice =>
  (catalogVariantId) => {
    const [stored] = products.flatMap((product) => {
      const variant = product.variants?.find((entry) => entry.catalogVariantId === catalogVariantId);
      if (variant !== undefined) {
        return [variant.priceMinor ?? 0];
      }
      return product.catalogVariantId === catalogVariantId ? [product.currentPriceMinor] : [];
    });
    return stored;
  };

/** The ends of prices the shop does not know to be the ones it stores, by Catalog variant. */
type UnconfirmedEnds = ReadonlyMap<string, SourceVariant['priceSource']>;

/**
 * Whether Pricing said it before what the shop took last. The time decides, not the revision: a scheduled price can have
 * a lower number than the one it follows. Within one instant the revision made later is the later answer.
 */
const isOlder = (said: NonNullable<SourceVariant['priceSource']>, taken: TakenSourcePrice) => {
  const observedAt = taken.observedAt?.getTime();
  const saidAt = DateTime.toEpochMillis(said.observedAt);
  return (
    observedAt !== undefined &&
    (saidAt < observedAt ||
      (saidAt === observedAt &&
        said.revision !== undefined &&
        said.priceId === taken.priceId &&
        said.revision < (taken.revision ?? 0)))
  );
};

/**
 * Why the variant's price is left out. One without its time cannot be put in order: once the shop took or heard a dated
 * one, it could be the price that ended or was replaced since. A price the shop cannot read (null) changes nothing.
 */
const priceLeftOut = (
  { priceNetMinor, priceSource }: SourceVariant,
  last: TakenSourcePrice | undefined,
): SourceNotApplied['reason'] | undefined => {
  if (last === undefined) {
    return undefined;
  }
  if (priceSource !== undefined) {
    return isOlder(priceSource, last) ? 'OLDER' : undefined;
  }
  return (priceNetMinor ?? null) !== null && last.observedAt !== null ? 'UNDATED' : undefined;
};

/** Why the variant's terms and quantity prices are left out: undated ones also when only a dated price is known. */
const termsLeftOut = (
  {
    discountsExcluded,
    lengthMm,
    minimumQuantity,
    orderMultiple,
    packageQuantity,
    priceTiers,
    termsStatedAt,
    weightGrams,
  }: SourceVariant,
  last: TakenSourcePrice | undefined,
): SourceNotApplied['reason'] | undefined => {
  if (last === undefined) {
    return undefined;
  }
  if (termsStatedAt !== undefined) {
    return last.termsStatedAt !== null && DateTime.toEpochMillis(termsStatedAt) < last.termsStatedAt.getTime()
      ? 'OLDER'
      : undefined;
  }
  const stated = [
    discountsExcluded,
    lengthMm,
    minimumQuantity,
    orderMultiple,
    packageQuantity,
    priceTiers,
    weightGrams,
  ].some((term) => term !== undefined);
  return stated && (last.termsStatedAt !== null || last.observedAt !== null) ? 'UNDATED' : undefined;
};

/** The variant without what the ERP stated of its sales: its row keeps the terms and quantity prices it has. */
const withoutTerms = ({
  discountsExcluded: _discounts,
  lengthMm: _length,
  minimumQuantity: _minimum,
  orderMultiple: _multiple,
  packageQuantity: _package,
  priceTiers: _tiers,
  seoDescription: _seoDescription,
  seoTitle: _seoTitle,
  termsStatedAt: _statedAt,
  unit: _unit,
  weightGrams: _weight,
  ...rest
}: SourceVariant): SourceVariant => rest;

type SourceSeoText = NonNullable<SourceVariant['seoTitle']>;
/** The SEO text unless the shop took the terms it was stated with, or later ones: staff may have changed it since. */
const newSeoText = (stated: SourceSeoText | undefined, last: TakenSourcePrice | undefined) =>
  stated === undefined ||
  ((last?.termsStatedAt ?? null) !== null && DateTime.toEpochMillis(stated.statedAt) <= Number(last?.termsStatedAt))
    ? undefined
    : stated;
const withNewSeo = (
  { seoDescription, seoTitle, ...rest }: SourceVariant,
  last: TakenSourcePrice | undefined,
): SourceVariant => {
  const [description, title] = [newSeoText(seoDescription, last), newSeoText(seoTitle, last)];
  const described: SourceVariant = description === undefined ? rest : { ...rest, seoDescription: description };
  return title === undefined ? described : { ...described, seoTitle: title };
};

/** What the row of a Catalog variant sells in by the ERP's word, and the last count the shop took of it. */
export interface SourceRow {
  readonly counted: NonNullable<Product['symmyStock']>[number] | undefined;
  /** It keeps terms the ERP stated in that unit: quantity prices, an order rule or a pack. */
  readonly termed: boolean;
  readonly unit: string;
}
/** The row linked to a Catalog variant, or undefined when there is none or its unit is not the ERP's. */
export type SourceRowOf = (catalogVariantId: string) => SourceRow | undefined;

/**
 * Whether the copy could not read the ERP's terms and names another unit than they gave the row: it is only the one
 * Inventory counted in when the copy read it, before the shop took those terms or after. Nothing orders the two. Terms
 * the row took before the shop kept their time are the ERP's all the same: a tier of a metre is none of a piece.
 */
const isForeignUnit = (
  { termsUnread, unit }: SourceVariant,
  last: TakenSourcePrice | undefined,
  row: SourceRow | undefined,
): boolean =>
  termsUnread === true &&
  unit !== undefined &&
  row !== undefined &&
  row.unit !== unit &&
  (row.termed || (last?.termsStatedAt ?? null) !== null);

/**
 * The variant without a count in another unit than its row sells in: none is converted. None at all is as much in every
 * unit, so a sell-out stays when some place was counted after the count the shop took last, and none before it.
 */
const withoutForeignCount = (variant: SourceVariant, counted: SourceRow['counted']): SourceVariant => {
  const { stockObservations, stockOnHand, ...rest } = variant;
  const places = Object.entries(stockObservations ?? {}).map(([place, at]) => ({
    at,
    known: counted?.observations?.[place],
  }));
  const isNewer =
    places.some(({ at, known }) => known === undefined || DateTime.isGreaterThan(at, known)) &&
    places.every(({ at, known }) => known === undefined || !DateTime.isLessThan(at, known));
  return stockOnHand === 0 && isNewer ? variant : rest;
};

/** The variant without a price: its row keeps the one it has. */
const withoutPrice = ({
  priceMissing: _missing,
  priceNetMinor: _price,
  priceRemoved: _removed,
  priceSource: _source,
  ...rest
}: SourceVariant): SourceVariant => rest;

/** Whether the price Pricing named is the very one the shop took last and still stores. */
const isTakenPrice = (
  said: SourceVariant['priceSource'],
  last: TakenSourcePrice | undefined,
  storedMinor: number | undefined,
): boolean =>
  said?.priceId !== undefined &&
  last?.priceId === said.priceId &&
  last.priceKey === said.priceKey &&
  last.priceMinor === storedMinor;

/**
 * Judges the command by what the shop took last. Two copies can run at once and the one that read earlier can write
 * later: its prices, quantity prices and terms are left out and named in `leftOut`, as are undated ones once the shop
 * knows a dated one. A removal counts only for the very price the shop took and
 * still stores. Of any other price (stored before this record, under another price key, or set by staff) the end is not
 * known here: nothing is taken off sale, and the variants are named in `unconfirmed` to be reported. When Pricing said
 * it is still recorded, so an older answer cannot put the price that ended back.
 * A shop that `hidesUnpriced` variants (AKROS) sells nothing Pricing has no price of: there an end counts whatever price
 * the row stores, and so does a price Pricing never had.
 * Terms that could not be read never undo those the shop took: another unit is left out with them, and so are its count
 * and its price. A price names no unit but the one stated beside it, and the copy itself sends none of a variant whose
 * units are known to differ. The end of the very price the shop took needs no unit.
 */
export const judgeSourcePrices = (
  command: SourceCommand,
  taken: TakenSourcePrices,
  stored: StoredSourcePrice,
  rowOf: SourceRowOf,
  hidesUnpriced: boolean,
) => {
  const unconfirmed = new Map<string, SourceVariant['priceSource']>();
  const leftOut: SourceNotApplied[] = [];
  const variants = command.variants.map((variant) => {
    const { catalogVariantId, priceMissing, priceNetMinor, priceRemoved, priceSource } = variant;
    const last = taken.get(catalogVariantId);
    const row = variant.termsUnread === true ? rowOf(catalogVariantId) : undefined;
    const isForeign = isForeignUnit(variant, last, row);
    const termsReason = isForeign ? 'UNDATED' : termsLeftOut(variant, last);
    if (termsReason !== undefined) {
      leftOut.push({ catalogVariantId, figure: 'TERMS', reason: termsReason });
    }
    const countable = isForeign ? withoutForeignCount(variant, row?.counted) : variant;
    const current = termsReason === undefined ? withNewSeo(variant, last) : withoutTerms(countable);
    const priceReason = priceLeftOut(variant, last);
    if (priceReason !== undefined) {
      leftOut.push({ catalogVariantId, figure: 'PRICE', reason: priceReason });
      return withoutPrice(current);
    }
    if (priceRemoved === undefined && !(hidesUnpriced && priceMissing === true)) {
      if (!isForeign) {
        return current;
      }
      // An equal number is stored, and is no word that the shop took this price.
      if ((priceNetMinor ?? null) !== null && priceNetMinor !== stored(catalogVariantId)) {
        leftOut.push({ catalogVariantId, figure: 'PRICE', reason: 'NOT_STORED' });
      }
      return withoutPrice(current);
    }
    if (isTakenPrice(priceSource, last, stored(catalogVariantId))) {
      return current;
    }
    unconfirmed.set(catalogVariantId, priceSource);
    return hidesUnpriced ? { ...withoutPrice(current), priceRemoved: true as const } : withoutPrice(current);
  });
  const judged: SourceCommand = { ...command, variants };
  return { command: judged, leftOut, unconfirmed };
};

/** The prices of the judged command no row stores after it. */
export const pricesNotStored = (command: SourceCommand, products: readonly Product[]): readonly SourceNotApplied[] => {
  const rows = products.map((product) => storedSourcePriceIn([product]));
  return command.variants.flatMap(({ catalogVariantId, priceNetMinor }) =>
    (priceNetMinor ?? null) === null || rows.some((stored) => stored(catalogVariantId) === priceNetMinor)
      ? []
      : [{ catalogVariantId, figure: 'PRICE', reason: 'NOT_STORED' } as const],
  );
};

const NOTHING_TAKEN: Omit<TakenSourcePrice, 'catalogVariantId'> = {
  observedAt: null,
  priceId: null,
  priceKey: null,
  priceMinor: null,
  removed: false,
  revision: null,
  termsStatedAt: null,
};

/** The record of the price a variant now stores, or the last one when the shop took none or the same one again. */
const priceTaken = (
  { catalogVariantId, priceNetMinor, priceRemoved, priceSource }: SourceVariant,
  last: TakenSourcePrice,
  stored: StoredSourcePrice,
): TakenSourcePrice => {
  const removed = priceRemoved === true;
  const priceMinor = stored(catalogVariantId);
  if (priceSource === undefined || priceMinor === undefined || !(removed || priceNetMinor === priceMinor)) {
    return last;
  }
  const { observedAt, priceId, priceKey, revision } = priceSource;
  if (priceId === undefined || revision === undefined) {
    return last;
  }
  // A revision that stopped being Current never is again, so the same one was Current all the time in between.
  return last.priceId === priceId &&
    last.priceKey === priceKey &&
    last.revision === revision &&
    last.removed === removed &&
    last.priceMinor === priceMinor
    ? last
    : { ...last, observedAt: DateTime.toDateUtc(observedAt), priceId, priceKey, priceMinor, removed, revision };
};

/** The record with only the time of an end the shop could not tie to its price: which price it took stays as it was. */
const endHeard = (last: TakenSourcePrice, said: SourceVariant['priceSource']): TakenSourcePrice => {
  const observedAt = said === undefined ? undefined : DateTime.toDateUtc(said.observedAt);
  return observedAt === undefined || observedAt.getTime() <= (last.observedAt?.getTime() ?? 0)
    ? last
    : { ...last, observedAt };
};

/**
 * What the shop newly took with the judged command, by the rows as they are after it: nothing when nothing changed.
 * `unconfirmed` are the ends the judgement left out, with when Pricing said them. They are kept also for a variant no
 * row holds yet: an older answer must not create it at the price that ended.
 */
export const newlyTakenSourcePrices = (
  command: SourceCommand,
  taken: TakenSourcePrices,
  stored: StoredSourcePrice,
  unconfirmed: UnconfirmedEnds,
): readonly TakenSourcePrice[] =>
  command.variants.flatMap((variant) => {
    const { catalogVariantId, termsStatedAt } = variant;
    const last = taken.get(catalogVariantId) ?? { ...NOTHING_TAKEN, catalogVariantId };
    const fenced = unconfirmed.has(catalogVariantId) ? endHeard(last, unconfirmed.get(catalogVariantId)) : last;
    if (stored(catalogVariantId) === undefined) {
      return fenced === last ? [] : [fenced];
    }
    const priced = priceTaken(variant, fenced, stored);
    const statedAt = termsStatedAt === undefined ? undefined : DateTime.toDateUtc(termsStatedAt);
    const next =
      statedAt === undefined || statedAt.getTime() === last.termsStatedAt?.getTime()
        ? priced
        : { ...priced, termsStatedAt: statedAt };
    return next === last ? [] : [next];
  });

/**
 * What the shop last took of the variants. Read under the head lock, or for a plan that is confirmed under it: whoever
 * records prices gives the head row a new version (`renewHeadVersion`).
 */
export const readTakenSourcePrices = Effect.fn('Merchandise.readTakenSourcePrices')(function* readTaken(
  transaction: MerchandiseReader,
  scope: StoreScope,
  variants: readonly Pick<SourceVariant, 'catalogVariantId'>[],
) {
  const rows = yield* transaction
    .select()
    .from(sourcePriceObservations)
    .where(
      and(
        whereScope(sourcePriceObservations, scope),
        inArray(
          sourcePriceObservations.catalogVariantId,
          variants.map(({ catalogVariantId }) => catalogVariantId),
        ),
      ),
    );
  return new Map(
    rows.map(({ legalEntityId: _company, tenantId: _tenant, ...row }): readonly [string, TakenSourcePrice] => [
      row.catalogVariantId,
      row,
    ]),
  );
});

export const recordTakenSourcePrices = (
  transaction: Pick<ScopedTransactionExecutor, 'insert'>,
  { legalEntityId, tenantId }: StoreScope,
  taken: readonly TakenSourcePrice[],
) =>
  transaction
    .insert(sourcePriceObservations)
    .values(taken.map((row) => ({ ...row, legalEntityId, tenantId })))
    .onConflictDoUpdate({
      set: {
        observedAt: sql`excluded.observed_at`,
        priceId: sql`excluded.price_id`,
        priceKey: sql`excluded.price_key`,
        priceMinor: sql`excluded.price_minor`,
        removed: sql`excluded.removed`,
        revision: sql`excluded.revision`,
        termsStatedAt: sql`excluded.terms_stated_at`,
      },
      target: [
        sourcePriceObservations.tenantId,
        sourcePriceObservations.legalEntityId,
        sourcePriceObservations.catalogVariantId,
      ],
    });
