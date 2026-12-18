import type { ContentScope } from '@app/content-contracts/scope';
import type { StorefrontRequestContext } from '@app/storefront-url-contracts';

/** Whether a scope is this request's own: its Channel and, for a Storefront, the application's own Storefront. */
export const servesScope = (scope: ContentScope, { application, channel }: StorefrontRequestContext): boolean =>
  scope.kind === 'TENANT' ||
  (scope.channel === channel && (scope.kind === 'CHANNEL' || scope.storefrontAppId === application.storefrontAppId));
