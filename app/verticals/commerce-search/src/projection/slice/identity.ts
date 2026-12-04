import { Schema } from 'effect';

const uuid = Schema.String.check(Schema.isUUID());
const tenantId = uuid.pipe(Schema.brand('DiscoverySliceTenantId'), Schema.decodeTo(uuid));
const sellingLegalEntityId = uuid.pipe(Schema.brand('DiscoverySliceSellingLegalEntityId'), Schema.decodeTo(uuid));
const storefrontAppIdText = Schema.String.check(
  Schema.isMaxLength(100),
  Schema.isPattern(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u),
);
const storefrontAppId = storefrontAppIdText.pipe(
  Schema.brand('DiscoverySliceStorefrontAppId'),
  Schema.decodeTo(storefrontAppIdText),
);
const marketIdText = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(300),
  Schema.isTrimmed(),
  Schema.makeFilter((value) =>
    value.isWellFormed() && !value.includes('\u0000') ? undefined : 'Expected well-formed Market text without NUL',
  ),
);
const marketId = marketIdText.pipe(Schema.brand('DiscoverySliceMarketId'), Schema.decodeTo(marketIdText));
const languageTag = Schema.String.check(
  Schema.isMinLength(2),
  Schema.isMaxLength(35),
  Schema.makeFilter((value) => {
    const message = 'Expected a canonical language tag';
    try {
      return Intl.getCanonicalLocales(value).at(0) === value ? undefined : message;
    } catch {
      return message;
    }
  }),
);

const sliceKeyFields = Schema.Struct({
  channel: Schema.Literal('B2C'),
  languageTag,
  marketId,
  sellingLegalEntityId,
  storefrontAppId,
  subjectClass: Schema.Literal('GUEST'),
  tenantId,
});
const sliceKeyNames = new Set(Object.keys(sliceKeyFields.fields));
const onlySliceKeyNames = Schema.Record(Schema.String, Schema.Unknown).check(
  Schema.makeFilter((value) =>
    Object.keys(value).every((name) => sliceKeyNames.has(name))
      ? undefined
      : 'Expected no property outside the slice natural key',
  ),
);

/**
 * Natural key of one Guest discovery slice. Tenant and selling Legal Entity come from the verified
 * scope of the projection work, never from a payload. The language is the exact canonical tag, not
 * a language family, and the Market is explicit: there is no default or first eligible Market.
 * A property outside the key is rejected by the schema itself, whatever options the caller decodes
 * with, so no further dimension can ride along unnoticed.
 */
export const DiscoverySliceKeySchema = onlySliceKeyNames.pipe(Schema.decodeTo(sliceKeyFields));
export type DiscoverySliceKey = typeof DiscoverySliceKeySchema.Type;

/**
 * The one spelling of a Tenant or selling Legal Entity identifier. A UUID is the same value in
 * either letter case, so it is compared and keyed in lower case. Opaque identifiers such as the
 * Market identifier stay case-sensitive.
 */
export const canonicalSliceUuid = (value: string): string => value.toLowerCase();

/**
 * One text per natural key. Every part carries its length, so a Market identifier that contains
 * the separator cannot collide with another slice. Tenant and selling Legal Entity enter in their
 * canonical spelling, so the letter case of a UUID never makes a second slice.
 */
export const discoverySliceIdentity = (key: DiscoverySliceKey): string =>
  [
    canonicalSliceUuid(key.tenantId),
    canonicalSliceUuid(key.sellingLegalEntityId),
    key.storefrontAppId,
    key.marketId,
    key.channel,
    key.languageTag,
    key.subjectClass,
  ]
    .map((part) => `${part.length}:${part}`)
    .join('|');
