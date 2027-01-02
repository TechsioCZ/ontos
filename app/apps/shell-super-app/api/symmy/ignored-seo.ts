import { Schema } from 'effect';

const ignoredText = Schema.String.pipe(Schema.OptionFromNullOr, Schema.toEncoded, Schema.optionalKey);

/**
 * SEO texts are managed only in the e-shop administration. An import that still sends them is accepted, because the
 * public bodies refuse unknown fields, and `withoutSeo` drops them before anything reaches an owner.
 */
export const IgnoredSeoSchema = Schema.Struct({ seoDescription: ignoredText, seoTitle: ignoredText });

export const withoutSeo = <Fields extends typeof IgnoredSeoSchema.Type>({
  seoDescription: _description,
  seoTitle: _title,
  ...fields
}: Fields) => fields;
