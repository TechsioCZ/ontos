import { Schema } from 'effect';

/*
 * What a Storefront Application states and serves so that a published sitemap stands at its own address (#1728, #1737).
 * The application passes the public document through on every request, forwards the conditional header and stores
 * nothing. The sitemap protocol judges a file by the address it is served from, so the index and its parts stand side by
 * side in the directory of the Storefront Site Scope, and the application states that directory and which document it
 * passes through, so the owner of the publication never has to guess either. The owner serves the index at the public
 * address of the document key and a part at `parts/<name>` below it; the application passes the file of that name beside
 * the index through to it.
 */

export const SITEMAP_RELAY_CONTRACT = 'ontos.channel-publication.storefront-sitemap-relay/1';

/** The index, and the whole sitemap where it has no parts, in the directory of the site scope. */
export const SITEMAP_RELAY_INDEX_FILE = 'sitemap.xml';

/** A part of a sitemap revision, beside the index: the names the publication gives its parts. */
export const SitemapRelayPartFileSchema = Schema.String.check(Schema.isPattern(/^sitemap-[A-Za-z0-9._-]{1,86}\.xml$/u));

/** Where the application states the relay of a site scope, below that scope's directory. */
export const SITEMAP_RELAY_STATEMENT_FILE = '.well-known/ontos-sitemap-relay.json';

// The brands are the ones the Storefront packages give the same two identifiers.
const StorefrontAppIdSchema = Schema.String.check(Schema.isMaxLength(100)).pipe(
  Schema.brand('StorefrontApplicationId'),
);
const StorefrontApplicationUuidSchema = Schema.String.check(Schema.isMaxLength(36)).pipe(
  Schema.brand('StorefrontApplicationUuid'),
);

export const SitemapRelayStatementSchema = Schema.Struct({
  application: Schema.Struct({
    storefrontAppId: StorefrontAppIdSchema,
    storefrontApplicationId: StorefrontApplicationUuidSchema,
  }),
  contract: Schema.Literal(SITEMAP_RELAY_CONTRACT),
  /** SHA-256, lower-case hexadecimal, of the public key of the document passed through; never the key itself. */
  documentKeyDigest: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u)),
  host: Schema.String.check(Schema.isMaxLength(253)),
  pathPrefix: Schema.String.check(Schema.isMaxLength(2048)),
});
export type SitemapRelayStatement = typeof SitemapRelayStatementSchema.Type;

/** The public directory of a site scope as it is stated: `/shop` is the directory `https://host/shop/`. */
export const sitemapRelayDirectory = (host: string, pathPrefix: string): string =>
  `https://${host}${pathPrefix === '/' ? '' : pathPrefix}/`;
