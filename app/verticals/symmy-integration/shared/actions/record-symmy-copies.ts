import { ProductUuidSchema } from '@app/catalog/domain/product';
import { Schema } from 'effect';

/** One record of what the shop does not hold yet. */
export const SymmyShopCopyIdSchema = Schema.String.check(Schema.isUUID()).pipe(Schema.brand('SymmyShopCopyId'));
const CopyCodeSchema = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2000));

/**
 * An instant of the database's clock in whole microseconds since 1970, as exact as the database keeps its own: a write
 * kept right after a read is told from one before it.
 */
export const SymmyCopyReadAtSchema = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

/**
 * A write the shop has not answered for: what it says, the id it was sent under, and when Pricing said each price it
 * carries. The digest leaves those times out, since every read has new ones; with them the very same request is sent.
 */
export const SymmyCopyAttemptSchema = Schema.Struct({
  digest: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)),
  id: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  /** By Catalog variant. */
  observedAt: Schema.Record(Schema.String, Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(40))),
});
export type SymmyCopyAttempt = typeof SymmyCopyAttemptSchema.Type;

/**
 * The one standing write of a product, kept before it is sent. `sentId` is new each time it is kept, so an answer is told
 * from one of a run whose write another run has replaced or repeated since.
 */
export const SymmySentCopySchema = Schema.Struct({
  attempt: SymmyCopyAttemptSchema,
  catalogProductId: ProductUuidSchema,
  sentId: SymmyShopCopyIdSchema,
});
export type SymmySentCopy = typeof SymmySentCopySchema.Type;

/**
 * What one copy into the shop left of one product. `copyIds` are the due records the copy read before it asked the
 * owners, so a change accepted meanwhile keeps its own record and is copied after it.
 */
export const RecordSymmyCopiesPayloadSchema = Schema.Struct({
  copies: Schema.Array(
    Schema.Struct({
      /** Of a SENT product: the write about to be sent. The answer names the one to send in its place. */
      attempt: Schema.optionalKey(SymmyCopyAttemptSchema),
      /** The product, once Catalog was read: then this names its record, whatever its source codes are. */
      catalogProductId: Schema.optionalKey(ProductUuidSchema),
      /** Of a DIFFERS product: why its variants differ and how many for each reason, in place of `reason`. */
      differences: Schema.Struct({
        reason: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
        variants: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
      }).pipe(Schema.NonEmptyArray, Schema.optionalKey),
      /** Every source code that names the product; none for a due product the company's source does not hold. */
      codes: Schema.Array(CopyCodeSchema).check(Schema.isMaxLength(2000)),
      copyIds: Schema.Array(SymmyShopCopyIdSchema).check(Schema.isMaxLength(5000)),
      /** The shop is done with the writes of `sentIds`. Without it they still wait and are sent again as they are. */
      endsWrite: Schema.optionalKey(Schema.Literal(true)),
      /**
       * A price of the product that Pricing has scheduled to start or end: the product is due again at that instant,
       * however long ago it was scheduled.
       */
      nextPriceChange: Schema.optionalKey(
        Schema.Struct({ at: Schema.DateTimeUtcFromString, catalogProductId: ProductUuidSchema }),
      ),
      /**
       * COPIED: the shop holds what the owners hold. DIFFERS: the shop refused it and a repeat cannot change that.
       * FAILED: it stays due and is copied again after a pause. DUE: a product a copy of every product is to check.
       * HELD: stock the shop refused for a `reason` that only a change of its source can end. Its records stay, are asked
       * for no more, and go with the next write of the product that the shop takes the stock by (`stockCodes`).
       * KEPT: stock the shop was not shown to take. Its records stay as they are and are due again after a pause that
       * grows as that of a FAILED product. With a product it says all a failed copy left of one only its stock asked for.
       * SENT: a write of the product is about to be sent; it settles nothing. While the shop has not answered the standing
       * write and the product says the same, that one is to be sent again; else this one takes its place, unless another
       * run kept a write of the product after `readAt`: then none is answered, and the owners are to be read again.
       * LISTED: every product of the company is recorded, so the next copy of every product is due a day later.
       * UNFINISHED: the import still works on the products of these records; they are looked at again after a pause, or
       * as soon as their last step settles.
       */
      outcome: Schema.Literals(['COPIED', 'DIFFERS', 'DUE', 'FAILED', 'HELD', 'KEPT', 'LISTED', 'SENT', 'UNFINISHED']),
      reason: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(200))),
      /**
       * The writes the record tells of, whether the shop answered them or not. When one of them no longer stands, another run has sent the product
       * since: nothing of the record is taken but the next price change, and what was due stays due.
       */
      sentIds: SymmyShopCopyIdSchema.pipe(Schema.NonEmptyArray, Schema.optionalKey),
      /**
       * The codes whose stock the shop took by the writes of `sentIds`, whatever else the product differs in: stock HELD
       * for them since before `readAt` is settled, since the run read Inventory after that.
       */
      stockCodes: Schema.optionalKey(Schema.Array(CopyCodeSchema).check(Schema.isMaxLength(2000))),
      /** How many variants of the product a DUE record stands for. */
      variants: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
    }),
  ).check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  /**
   * The `readAt` of the due records the run began with: it read the owners after that. A run whose read is too old to be
   * compared with the writes kept since is refused whole, and begins again.
   */
  readAt: SymmyCopyReadAtSchema,
});
export type RecordSymmyCopiesPayload = typeof RecordSymmyCopiesPayloadSchema.Type;

export const RecordSymmyCopiesResultSchema = Schema.Struct({
  recorded: Schema.Int,
  /** The write to send of each SENT product; none of a product another run has sent since this one read it. */
  sent: Schema.Array(SymmySentCopySchema),
});

export class RecordSymmyCopiesRejected extends Schema.TaggedError<RecordSymmyCopiesRejected>()(
  'RecordSymmyCopiesRejected',
  {
    code: Schema.Literals(['symmy_copies_denied', 'symmy_copies_unavailable']),
    reason: Schema.String,
  },
) {}
