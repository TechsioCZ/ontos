import { storefrontClientTokenProblems } from '@app/shared-contracts/storefront-client-token';
import { HttpApiMiddleware } from 'effect/http-api';

/**
 * Boundary of the unauthenticated token endpoint: limits before decoding, RFC 6749 problems for every refusal, and
 * nothing cacheable.
 */
export class StorefrontClientTokenBoundary extends HttpApiMiddleware.Service<StorefrontClientTokenBoundary>()(
  '@app/shell-super-app/api/auth/storefront-client/boundary/StorefrontClientTokenBoundary',
  { error: storefrontClientTokenProblems },
) {}
