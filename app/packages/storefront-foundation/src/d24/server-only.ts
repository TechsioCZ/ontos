import { Schema } from 'effect';

/**
 * Present in every module of the server-only subpaths (`d24` and `bff`), which hold the application's credential, its
 * tokens and the visitors' sessions. Each of those modules imports this one for its side effect, so the marker is
 * in any client build that bundles one of them: the application's build scan fails on it, and a browser that somehow ran
 * the code stops at the first line instead of holding a credential. A test enforces the import, so the claim is checked
 * and not a convention.
 */
export const STOREFRONT_SERVER_ONLY_MARKER = 'ontos:storefront-server-only-module' as const;

/** What stops a server-only module that is run where there is a window. */
class ServerOnlyModuleInBrowserError extends Schema.TaggedError<ServerOnlyModuleInBrowserError>()(
  'ServerOnlyModuleInBrowserError',
  { marker: Schema.Literal(STOREFRONT_SERVER_ONLY_MARKER) },
) {}

if ('window' in globalThis) {
  throw new ServerOnlyModuleInBrowserError({ marker: STOREFRONT_SERVER_ONLY_MARKER });
}
