import { Schema } from 'effect';

/** A stored Commerce Search configuration record (a revision, validation or activation): a lower-case UUID. */
export const ConfigurationRecordIdSchema = Schema.String.check(
  Schema.isUUID(),
  Schema.makeFilter((value) => value === value.toLowerCase()),
).pipe(Schema.brand('ConfigurationRecordId'));

const representable = Schema.makeFilter((text: string) => !text.includes('\u0000') && text.isWellFormed());
/** Merchandising text: non-empty, trimmed, at most 200 characters, no U+0000 and no unpaired surrogate. */
export const MerchandisingTextSchema = Schema.String.check(
  Schema.isNonEmpty(),
  Schema.isTrimmed(),
  Schema.isMaxLength(200),
  representable,
);
export const MerchandisingRuleIdSchema = MerchandisingTextSchema.pipe(Schema.brand('MerchandisingRuleId'));
