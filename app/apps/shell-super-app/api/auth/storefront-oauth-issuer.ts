import { Context } from 'effect';

import type { StorefrontOAuthIssuerContract } from './service.ts';

export class StorefrontOAuthIssuer extends Context.Service<StorefrontOAuthIssuer, StorefrontOAuthIssuerContract>()(
  '@app/shell-super-app/api/auth/storefront-oauth-issuer/StorefrontOAuthIssuer',
) {}
