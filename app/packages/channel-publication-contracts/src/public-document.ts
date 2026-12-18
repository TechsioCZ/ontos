import { Schema } from 'effect';

/**
 * The opaque address of one publicly served document. It is the only input of an anonymous request:
 * the owner derives the Tenant and the Publication Target from it, so it carries no readable identity.
 * At most 100 characters: the router of the owner reads no longer path segment.
 */
export const PublicDocumentKeySchema = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{32,100}$/u)).pipe(
  Schema.brand('ChannelPublicationPublicDocumentKey'),
);
export type PublicDocumentKey = typeof PublicDocumentKeySchema.Type;
