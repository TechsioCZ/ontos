import { Schema } from 'effect';

/*
 * The four outputs the product confirmed as standard (#1719). Support of a format, a Tenant's configuration, active
 * issuance and recipient use are four different facts; this module keeps the first as code and refuses to infer the
 * others from it.
 */

export const PublicationOutputSchema = Schema.Literals(['SITEMAP', 'GOOGLE_MERCHANT', 'HEUREKA', 'ZBOZI']);
export type PublicationOutput = typeof PublicationOutputSchema.Type;

/** A product feed. Each one has its own recipient and needs explicit configuration and activation. */
export const FeedOutputSchema = Schema.Literals(['GOOGLE_MERCHANT', 'HEUREKA', 'ZBOZI']);
type FeedOutput = typeof FeedOutputSchema.Type;

/** How a target of an output comes to issue. Only a feed needs the Tenant to activate it. */
const ActivationModeSchema = Schema.Literals(['STANDARD', 'EXPLICIT_TENANT_ACTIVATION']);
type ActivationMode = typeof ActivationModeSchema.Type;

const ContextKindSchema = Schema.Literals(['SITE_SCOPE', 'COMMERCIAL_FEED']);

const RecipientKindSchema = Schema.Literals(['RECIPIENT_CLASS', 'SPECIFIC_RECIPIENT']);

const InventoryEntrySchema = Schema.Struct({
  activation: ActivationModeSchema,
  contextKind: ContextKindSchema,
  output: PublicationOutputSchema,
  recipientKind: RecipientKindSchema,
});
type InventoryEntry = typeof InventoryEntrySchema.Type;

const feedEntry = (output: FeedOutput): InventoryEntry => ({
  activation: 'EXPLICIT_TENANT_ACTIVATION',
  contextKind: 'COMMERCIAL_FEED',
  output,
  recipientKind: 'SPECIFIC_RECIPIENT',
});

/**
 * The approved standard set. A format that is not listed is not supported and is not implicit scope, and a count of
 * formats is not a count of targets: two sitemaps of two site scopes are one format.
 */
export const PUBLICATION_OUTPUT_INVENTORY = {
  GOOGLE_MERCHANT: feedEntry('GOOGLE_MERCHANT'),
  HEUREKA: feedEntry('HEUREKA'),
  SITEMAP: { activation: 'STANDARD', contextKind: 'SITE_SCOPE', output: 'SITEMAP', recipientKind: 'RECIPIENT_CLASS' },
  ZBOZI: feedEntry('ZBOZI'),
} satisfies Readonly<Record<PublicationOutput, InventoryEntry>>;

export const isSupportedOutput = Schema.is(PublicationOutputSchema);
export const isFeedOutput = Schema.is(FeedOutputSchema);

export const activationModeOf = (output: PublicationOutput): ActivationMode =>
  PUBLICATION_OUTPUT_INVENTORY[output].activation;
