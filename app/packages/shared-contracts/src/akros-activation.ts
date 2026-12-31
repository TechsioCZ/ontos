import { Schema } from 'effect';

export const AkrosStorefrontOriginSchema = Schema.String.check(
  Schema.isPattern(/^https:\/\/[a-z0-9.-]+(?::\d{1,5})?$/u),
  Schema.makeFilter((value) => URL.canParse(value) && new URL(value).origin === value),
);
