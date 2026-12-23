import { Schema, SchemaParser } from 'effect';
import { constTrue, constUndefined } from 'effect/Function';

const uuid = Schema.String.check(Schema.isUUID());
const tenantId = uuid.pipe(Schema.brand('SignedInDiscoveryTenantId'), Schema.decodeTo(uuid));
const storefrontAppIdText = Schema.String.check(
  Schema.isMaxLength(100),
  Schema.isPattern(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u),
);
const storefrontAppId = storefrontAppIdText.pipe(
  Schema.brand('SignedInDiscoveryStorefrontAppId'),
  Schema.decodeTo(storefrontAppIdText),
);
const marketIdText = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300), Schema.isTrimmed());
const marketId = marketIdText.pipe(Schema.brand('SignedInDiscoveryMarketId'), Schema.decodeTo(marketIdText));
const languageTag = Schema.String.check(
  Schema.isMinLength(2),
  Schema.isMaxLength(100),
  Schema.makeFilter((value) => {
    try {
      return Intl.getCanonicalLocales(value).length === 1 ? undefined : 'Expected a language tag';
    } catch {
      return 'Expected a language tag';
    }
  }),
);
/** Validate the wire before a Struct could silently discard a caller-supplied identity or visibility. */
export const strictDiscoveryWire = <S extends Schema.Codec<unknown, unknown>>(schema: S): S['Rebuild'] => {
  const encoded = Schema.toEncoded(schema);
  const parse = SchemaParser.decodeUnknownEffect(encoded, { onExcessProperty: 'error' });
  const wire = Schema.declareConstructor<S['Encoded']>()([], () => (input) => parse(input), {
    toCodecJson: constUndefined,
  }).check(
    Schema.makeFilter(constTrue, {
      representation: { id: 'customer-context/strict-storefront-discovery', payload: null, schemas: [encoded.ast] },
      toJsonSchema: ({ schemas: [structure] }) => structure ?? { not: {} },
    }),
  );
  return schema.rebuild(wire.pipe(Schema.decodeTo(schema)).ast);
};

const proof = Schema.String.check(
  Schema.isMaxLength(4096),
  Schema.isPattern(/^ccc:discovery:v1:[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{24,}$/u),
);
export const discoveryProof = proof.pipe(Schema.brand('StorefrontDiscoveryProof'), Schema.decodeTo(proof));
export const retailProfileId = uuid.pipe(Schema.brand('SignedInDiscoveryProfileId'), Schema.decodeTo(uuid));
export const discoveryTuple = { channel: Schema.Literal('B2C'), languageTag, marketId, storefrontAppId, tenantId };
/** A business buyer discovers only on the B2B Channel, and only for one named Counterparty. */
export const counterpartyDiscoveryTuple = { ...discoveryTuple, channel: Schema.Literal('B2B') };
export const counterpartyId = uuid.pipe(Schema.brand('SignedInDiscoveryCounterpartyId'), Schema.decodeTo(uuid));
export const denied = Schema.Struct({ outcome: Schema.Literal('DENIED') });
export const unavailable = Schema.Struct({ outcome: Schema.Literal('UNAVAILABLE'), retryable: Schema.Literal(true) });
