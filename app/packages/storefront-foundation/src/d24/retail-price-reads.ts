import './server-only.ts';
import type { StorefrontProblemCode } from '@app/commerce-storefront-api-contracts/error-catalogue';
import type { StorefrontPrice } from '@app/commerce-storefront-api-contracts/price';
import { Context, Effect, Layer, Redacted } from 'effect';

import { StorefrontDeployment } from '../host/deployment.ts';
import { withOptional } from '../optional-key.ts';
import type { OwnerFactsError, OwnerRefusal } from '../resolution/owner-answer.ts';
import { OwnerResponseMismatchError } from '../resolution/owner-response-mismatch-error.ts';
import type { ExactPurchaseQuery } from '../resolution/price-facts.ts';
import { isSessionReference } from '../bff/customer-session.ts';
import { D24Reader } from './d24-reader.ts';

export interface RetailPriceQuery extends Omit<ExactPurchaseQuery, 'customerSession'> {
  /** The server-held Commerce Portal session of the signed-in visitor. A read without one is not made. */
  readonly customerSession: Redacted.Redacted;
  readonly profileId: string;
}

/**
 * What the protected read came to. `SESSION_REFUSED` is the API refusing the session (missing, expired, invalid or
 * revoked): it is the visitor's, it opens nothing, and the read is never answered again as a public one.
 */
export type RetailPriceAnswer =
  | { readonly facts: StorefrontPrice; readonly outcome: 'DISCLOSED' }
  | OwnerRefusal
  | { readonly code: StorefrontProblemCode; readonly outcome: 'SESSION_REFUSED'; readonly ownerCorrelation?: string };

export interface RetailPriceReadsService {
  readonly read: (query: RetailPriceQuery) => Effect.Effect<RetailPriceAnswer, OwnerFactsError>;
}

/**
 * The display price of the signed-in customer's own Retail profile. No owner publishes it for use yet (#325, #332,
 * #895), so nothing renders it; this is the boundary a later renderer meets, with no downgrade to the public price.
 */
export class RetailPriceReads extends Context.Service<RetailPriceReads, RetailPriceReadsService>()(
  '@app/storefront-foundation/d24/retail-price-reads/RetailPriceReads',
) {
  static readonly layer = Layer.effect(
    RetailPriceReads,
    Effect.gen(function* build() {
      const { profile } = yield* StorefrontDeployment;
      const reader = yield* D24Reader;
      const service: RetailPriceReadsService = {
        read: Effect.fn('RetailPriceReads.read')(function* readRetailPrice({
          context,
          customerSession,
          productRef,
          profileId,
          quantity,
          unitId,
          variantRef,
        }) {
          yield* reader.admit(context);
          // The session is sent as a header: a value that is not shaped like a reference never leaves this process.
          if (!customerSession.pipe(Redacted.value, isSessionReference)) {
            return { code: 'CUSTOMER_SESSION_INVALID', outcome: 'SESSION_REFUSED' } as const;
          }
          if (
            productRef.tenantId !== context.application.tenantId ||
            variantRef.tenantId !== context.application.tenantId
          ) {
            return { outcome: 'NOT_DISCLOSED' } as const;
          }
          const locale = profile.languages.find(({ language }) => language === context.language)?.catalogLocale;
          if (locale === undefined) {
            return yield* new OwnerResponseMismatchError({
              reason: 'The language has no Catalog locale in the deployment',
            });
          }
          const result = yield* reader.read({
            call: (client) =>
              client['retail-product-price'].read({
                params: { productId: productRef.resourceId, profileId, variantId: variantRef.resourceId },
                query: { locale, quantity, unitId, ...withOptional({}, 'marketId', context.market?.marketId) },
              }),
            context,
            customerSession,
            operation: 'retail-product-price.read',
          });
          if (result.outcome === 'REFUSED') {
            return result.refusal;
          }
          if (result.outcome === 'SESSION_REFUSED') {
            return result;
          }
          const answer = result.value;
          return answer.productId === productRef.resourceId &&
            answer.profileId === profileId &&
            answer.price.variantId === variantRef.resourceId &&
            answer.price.quantity === quantity &&
            answer.price.unitId === unitId
            ? ({ facts: answer.price, outcome: 'DISCLOSED' } as const)
            : yield* new OwnerResponseMismatchError({
                reason: 'The Retail price answer is not for the purchase asked',
              });
        }),
      };
      return service;
    }),
  );
}
