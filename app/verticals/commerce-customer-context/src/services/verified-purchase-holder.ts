import { ReadHandlerUnavailable, ReadPermissionDenied } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import type { TransactionAborted } from '@app/core-runtime/sdk';
import type { PurchasePurposeContextRequest } from '@app/commerce-customer-context-contracts/domain/purchase-purpose-context';
import { Effect, Match, Option } from 'effect';

import type { PurchasePurposeContextServices } from '../api/issue-purchase-purpose-context.read.ts';
import {
  purchasePurposeMarketEligibility,
  counterpartyProfileInTransaction,
  subjectRestrictionsInTransaction,
} from './purchase-purpose-market.ts';
import type { PurchasePurposeMarketCall } from './purchase-purpose-market.ts';

/**
 * What a Read of an owner other than this one is given to find the Customer Profile of the holder of a purchase-purpose
 * context (E29 Q2, ADR-0041): the claim and the reference it was handed, and this Read's own Market call and transaction.
 */
export interface VerifiedPurchaseHolderPorts {
  readonly inTransaction: <A, E>(
    body: (services: PurchasePurposeContextServices) => Effect.Effect<A, E>,
  ) => Effect.Effect<A, E | TransactionAborted>;
  readonly resolveMarket: PurchasePurposeMarketCall;
  readonly scope: OperationalScope;
}

const denied = (reason: string) => new ReadPermissionDenied({ code: 'read_permission_denied', reason });

const unavailable = (reason: string) => new ReadHandlerUnavailable({ code: 'read_handler_unavailable', reason });

/**
 * Verifies the context again with this owner's own authority in verifier mode, at this use, and reads the Customer
 * Profile of the holder it names. A context that does not verify, a Guest and a holder whose Counterparty has no
 * purchasing profile are refused; an owner that cannot answer is unavailable. The Tenant, company and Storefront are
 * those of the operation, and a claim that names another is refused before anything is read.
 */
export const verifiedPurchaseHolderProfile = Effect.fn('VerifiedPurchaseHolder.profile')(
  function* verifiedPurchaseHolderProfile(
    input: { readonly claim: PurchasePurposeContextRequest; readonly contextRef: string },
    ports: VerifiedPurchaseHolderPorts,
  ) {
    const { legalEntityId, tenantId, trustedStorefrontId: storefrontId } = ports.scope;
    const { claim } = input;
    if (
      legalEntityId === undefined ||
      storefrontId === undefined ||
      claim.scope.storefrontId !== storefrontId ||
      claim.scope.tenantId !== tenantId ||
      claim.scope.sellingLegalEntityId !== legalEntityId
    ) {
      return yield* denied(
        'A purchase-purpose context requires the trusted Tenant, company and Storefront of the operation',
      );
    }
    const { holder } = claim.scope;
    if (holder.kind !== 'PRINCIPAL') {
      return yield* denied('Only a signed-in holder has a Customer Profile');
    }
    const market = yield* purchasePurposeMarketEligibility(
      ports.resolveMarket,
      { legalEntityId, storefrontId, tenantId },
      claim.scope,
      counterpartyProfileInTransaction((lookup) =>
        ports.inTransaction((services) => services.counterpartyProfile(lookup)),
      ),
      subjectRestrictionsInTransaction((subject) =>
        ports.inTransaction((services) => services.subjectRestrictions(subject)),
      ),
    );
    const verified = yield* ports.inTransaction((services) =>
      services
        .verifierAuthorityWith(market, { holder, storefrontId })
        .verify({ contextRef: input.contextRef, request: claim }),
    );
    yield* Match.value(verified).pipe(
      Match.tag('PURCHASE_CONTEXT_UNAVAILABLE', () =>
        Effect.fail(unavailable('The purchase-purpose context cannot currently be verified')),
      ),
      Match.tag('PURCHASE_CONTEXT_VERIFIED', ({ evidence }) =>
        evidence.subjectAuthority.kind === 'PROFILE'
          ? Effect.void
          : Effect.fail(denied('The purchase-purpose context is not held by a profile')),
      ),
      Match.orElse(() => Effect.fail(denied('The purchase-purpose context is not verified for its holder'))),
    );
    const { purchasingSubject } = holder;
    if (purchasingSubject.kind === 'RETAIL_PROFILE') {
      return { kind: 'RETAIL', resourceId: purchasingSubject.profileResourceId } as const;
    }
    const profileId = yield* ports
      .inTransaction((services) =>
        services.counterpartyProfile({
          counterpartyResourceId: purchasingSubject.counterpartyResourceId,
          principalId: holder.principalId,
        }),
      )
      .pipe(Effect.catchTag('PurchasePurposeOwnerUnavailable', () => Effect.succeed(Option.none<string>())));
    if (Option.isNone(profileId)) {
      return yield* denied('The holder has no purchasing profile for this Counterparty');
    }
    return { kind: 'COUNTERPARTY', resourceId: profileId.value } as const;
  },
);
