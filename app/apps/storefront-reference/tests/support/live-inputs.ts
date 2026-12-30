import { Result, Schema } from 'effect';

const nodeProcess = process.getBuiltinModule('node:process');
const optional = Schema.optionalKey(Schema.String);
/** What the operator names for the journeys on a deployed shop. Without the shop, its language and a query none can run. */
export const settings = Result.getOrThrow(
  Schema.decodeUnknownResult(
    Schema.Struct({
      RUN_PRODUCT_NAME: optional,
      STOREFRONT_LIVE_BASE_URL: Schema.NonEmptyString,
      STOREFRONT_LIVE_COMPANY: optional,
      STOREFRONT_LIVE_EMAIL: optional,
      STOREFRONT_LIVE_FACET: optional,
      STOREFRONT_LIVE_FILTER_ID: optional,
      STOREFRONT_LIVE_HIDDEN_NAME: optional,
      STOREFRONT_LIVE_LANGUAGE: Schema.NonEmptyString,
      STOREFRONT_LIVE_LOGIN_PATH: optional,
      STOREFRONT_LIVE_NO_PRICE_NAME: optional,
      STOREFRONT_LIVE_OTHER_COMPANY: optional,
      STOREFRONT_LIVE_OTHER_LANGUAGE: optional,
      STOREFRONT_LIVE_PAGE_QUERY: optional,
      STOREFRONT_LIVE_PASSWORD: optional,
      STOREFRONT_LIVE_PRIVATE_NAME: optional,
      STOREFRONT_LIVE_QUERY: Schema.NonEmptyString,
      STOREFRONT_LIVE_REVOKE: optional,
      STOREFRONT_LIVE_UNAVAILABLE_QUERY: optional,
      STOREFRONT_LIVE_UNKNOWN_STOCK_NAME: optional,
      STOREFRONT_LIVE_VARIANT: optional,
    }),
  )(nodeProcess.env),
);
