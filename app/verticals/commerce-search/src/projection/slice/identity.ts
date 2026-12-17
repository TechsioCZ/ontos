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

/** The Party Registry Counterparty one company's index is sealed for, in its one canonical lowercase spelling. */
const counterpartyIdText = Schema.String.check(Schema.isUUID(), Schema.isLowercased());
export const DiscoverySliceCounterpartyIdSchema = counterpartyIdText.pipe(
  Schema.brand('DiscoverySliceCounterpartyId'),
  Schema.decodeTo(counterpartyIdText),
);

const tupleFields = { languageTag, marketId, sellingLegalEntityId, storefrontAppId, tenantId };
const guestKeyFields = Schema.Struct({
  ...tupleFields,
  channel: Schema.Literal('B2C'),
  // A Guest key carrying a company would otherwise decode as the Guest slice and drop the company unnoticed.
  counterpartyId: Schema.optionalKey(Schema.Never),
  subjectClass: Schema.Literal('GUEST'),
});
const counterpartyKeyFields = Schema.Struct({
  ...tupleFields,
  channel: Schema.Literal('B2B'),
  counterpartyId: DiscoverySliceCounterpartyIdSchema,
  subjectClass: Schema.Literal('COUNTERPARTY'),
});
const sliceKeyNames = new Set([...Object.keys(guestKeyFields.fields), ...Object.keys(counterpartyKeyFields.fields)]);
const onlySliceKeyNames = Schema.Record(Schema.String, Schema.Unknown).check(
  Schema.makeFilter((value) =>
    Object.keys(value).every((name) => sliceKeyNames.has(name))
      ? undefined
      : 'Expected no property outside the slice natural key',
  ),
);

/**
 * Natural key of one discovery slice: the public Guest slice of a B2C tuple, or the slice of exactly one company
 * (Counterparty) on a B2B tuple. Tenant and selling Legal Entity come from the verified scope of the projection work,
 * never from a payload. The language is the exact canonical tag, not a language family, and the Market is explicit:
 * there is no default or first eligible Market. A company slice is never shared: two Counterparties of one tuple
 * are two slices, and neither is ever the Guest slice. A property outside the key is rejected by the schema itself,
 * whatever options the caller decodes with, so no further dimension can ride along unnoticed.
 */
export const DiscoverySliceKeySchema = onlySliceKeyNames.pipe(
  Schema.decodeTo(Schema.Union([guestKeyFields, counterpartyKeyFields])),
);
export type DiscoverySliceKey = typeof DiscoverySliceKeySchema.Type;
export type GuestDiscoverySliceKey = Extract<DiscoverySliceKey, { readonly subjectClass: 'GUEST' }>;
export type CounterpartyDiscoverySliceKey = Extract<DiscoverySliceKey, { readonly subjectClass: 'COUNTERPARTY' }>;
export type DiscoverySliceCounterpartyId = CounterpartyDiscoverySliceKey['counterpartyId'];

/** The audience a slice serves: the public Guest, or one named company. */
export type DiscoverySliceAudience =
  | { readonly subjectClass: 'GUEST' }
  | { readonly counterpartyId: string; readonly subjectClass: 'COUNTERPARTY' };

export const discoverySliceAudience = (key: DiscoverySliceKey): DiscoverySliceAudience =>
  key.subjectClass === 'GUEST'
    ? { subjectClass: 'GUEST' }
    : { counterpartyId: key.counterpartyId, subjectClass: 'COUNTERPARTY' };

/**
 * The one spelling of a Tenant or selling Legal Entity identifier. A UUID is the same value in
 * either letter case, so it is compared and keyed in lower case. Opaque identifiers such as the
 * Market identifier stay case-sensitive.
 */
export const canonicalSliceUuid = (value: string): string => value.toLowerCase();

/**
 * One text per natural key. Every part carries its length, so a Market identifier that contains
 * the separator cannot collide with another slice. Tenant and selling Legal Entity enter in their
 * canonical spelling, so the letter case of a UUID never makes a second slice. A company slice adds its
 * Counterparty as the last part; the Guest identity is unchanged by the company dimension.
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
    ...(key.subjectClass === 'GUEST' ? [] : [canonicalSliceUuid(key.counterpartyId)]),
  ]
    .map((part) => `${part.length}:${part}`)
    .join('|');
