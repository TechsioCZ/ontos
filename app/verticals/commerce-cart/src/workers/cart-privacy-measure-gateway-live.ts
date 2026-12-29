import { and, eq } from 'drizzle-orm';
import { Effect, Layer } from 'effect';

import { CartDatabase, inCartScope } from '../database/client.ts';
import { finalCartCandidates } from '../database/schema.ts';
import { FINAL_CANDIDATE_PROTECTED_SCOPES } from '../services/cart-protected-scopes.ts';
import { CartPrivacyMeasureGateway, unavailableCartPrivacyMeasureGateway } from './cart-privacy-measure-gateway.ts';
import { CartProtectedScopesUnavailable } from './cart-protected-scopes-unavailable.ts';

/**
 * The Cart's gateway for Privacy measures: the protected scopes come from the Cart's own Final Cart Candidate rows under
 * the verified Tenant and Legal Entity. The physical measure and the report to Privacy stay the unavailable defaults until
 * the Cart has an executor and Privacy admits it as an owner of dispatched measures; so nothing is executed or claimed.
 */
export const CartPrivacyMeasureGatewayLive = Layer.effect(
  CartPrivacyMeasureGateway,
  Effect.gen(function* makeCartPrivacyMeasureGateway() {
    const database = yield* CartDatabase;
    return {
      ...unavailableCartPrivacyMeasureGateway,
      protectedScopesOf: Effect.fn('CartPrivacyMeasureGateway.protectedScopesOf')(function* protectedScopesOf({
        cartId,
        legalEntityId,
        tenantId,
      }) {
        const [candidate] = yield* inCartScope(database, { legalEntityId, tenantId }, (transaction) =>
          transaction
            .select({ candidateId: finalCartCandidates.candidateId })
            .from(finalCartCandidates)
            .where(and(eq(finalCartCandidates.tenantId, tenantId), eq(finalCartCandidates.cartId, cartId)))
            .limit(1),
        ).pipe(
          Effect.mapError((cause) =>
            Object.defineProperty(
              new CartProtectedScopesUnavailable({ reason: 'The Final Cart Candidate of the Cart cannot be read' }),
              'cause',
              { enumerable: false, value: cause },
            ),
          ),
        );
        return candidate === undefined ? [] : FINAL_CANDIDATE_PROTECTED_SCOPES;
      }),
    };
  }),
);
