import { ProductUuidSchema } from '@app/catalog/domain/product';
import { Schema } from 'effect';

/** One record of what the shop does not hold yet. */
export const SymmyShopCopyIdSchema = Schema.String.check(Schema.isUUID()).pipe(Schema.brand('SymmyShopCopyId'));
const CopyCodeSchema = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2000));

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
 * What one copy into the shop left of one product. `copyIds` are the due records the copy read before it asked the
 * owners, so a change accepted meanwhile keeps its own record and is copied after it.
 */
export const RecordSymmyCopiesPayloadSchema = Schema.Struct({
  copies: Schema.Array(
    Schema.Struct({
      /** Of a SENT or FAILED product: the write to repeat as the same request while the product says the same. */
      attempt: Schema.optionalKey(SymmyCopyAttemptSchema),
      /** The product, once Catalog was read: then this names its record, whatever its source codes are. */
      catalogProductId: Schema.optionalKey(ProductUuidSchema),
      /** Every source code that names the product; none for a due product the company's source does not hold. */
      codes: Schema.Array(CopyCodeSchema).check(Schema.isMaxLength(2000)),
      copyIds: Schema.Array(SymmyShopCopyIdSchema).check(Schema.isMaxLength(5000)),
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
       * SENT: a write of the product is about to be sent; it settles nothing, and a restart finds what was sent.
       * LISTED: every product of the company is recorded, so the next copy of every product is due a day later.
       * UNFINISHED: the import still works on the products of these records; they are looked at again after a pause, or
       * as soon as their last step settles.
       */
      outcome: Schema.Literals(['COPIED', 'DIFFERS', 'DUE', 'FAILED', 'LISTED', 'SENT', 'UNFINISHED']),
      reason: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(200))),
      /** How many variants of the product a DUE record stands for. */
      variants: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
    }),
  ).check(Schema.isMinLength(1), Schema.isMaxLength(200)),
});
export type RecordSymmyCopiesPayload = typeof RecordSymmyCopiesPayloadSchema.Type;

export const RecordSymmyCopiesResultSchema = Schema.Struct({ recorded: Schema.Int });

export class RecordSymmyCopiesRejected extends Schema.TaggedError<RecordSymmyCopiesRejected>()(
  'RecordSymmyCopiesRejected',
  {
    code: Schema.Literals(['symmy_copies_denied', 'symmy_copies_unavailable']),
    reason: Schema.String,
  },
) {}
