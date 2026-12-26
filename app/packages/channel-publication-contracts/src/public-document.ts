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

const documentPath = /^\/(?:[^/?#]+\/)*channel-publication\/public\/(?<key>[^/?#]+)$/u;
const loopbackHosts = new Set(['127.0.0.1', '[::1]', 'localhost']);
const isKey = Schema.is(PublicDocumentKeySchema);

/** Only the owner document route, including any deployment base path. Never a part, query or redirect. */
export const publicDocumentKeyOf = (address: string): PublicDocumentKey | undefined => {
  const url = URL.parse(address);
  if (
    url === null ||
    url.href !== address ||
    !(url.protocol === 'https:' || (url.protocol === 'http:' && loopbackHosts.has(url.hostname))) ||
    url.username !== '' ||
    url.password !== '' ||
    /[?#]/u.test(address)
  ) {
    return undefined;
  }
  const key = documentPath.exec(url.pathname)?.groups?.['key'];
  return isKey(key) ? key : undefined;
};

export const PublicDocumentUrlSchema = Schema.String.check(
  Schema.isMaxLength(4096),
  Schema.makeFilter((address) => publicDocumentKeyOf(address) !== undefined || 'Expected a publication document URL'),
);
