import type { Auth } from 'better-auth';
import { Context } from 'effect';

import type { storefrontOAuthProvider } from './storefront-oauth-provider.ts';

type NativeStorefrontAuth = Auth<{ plugins: [...ReturnType<typeof storefrontOAuthProvider>] }>;

export type StorefrontOAuthIssuerContract = Pick<NativeStorefrontAuth, 'handler'> &
  Pick<
    NativeStorefrontAuth['api'],
    | 'adminCreateOAuthClient'
    | 'adminUpdateOAuthClient'
    | 'inspectStorefrontBearerForGateway'
    | 'introspectStorefrontBearer'
  >;

export class StorefrontOAuthIssuer extends Context.Service<StorefrontOAuthIssuer, StorefrontOAuthIssuerContract>()(
  '@app/shell-super-app/api/auth/storefront-oauth-issuer/StorefrontOAuthIssuer',
) {}
