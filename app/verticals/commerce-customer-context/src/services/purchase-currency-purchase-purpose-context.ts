/**
 * The Purchase Currency context port for a purchase that names a pre-write candidate instead of a stored Cart (#1959,
 * #1930). The claimed context revision is the purchase-purpose reference Customer Context issued; it is verified from
 * the owner facts for exactly this candidate, subject, Market and Storefront, and no Cart or invented revision is
 * needed. A purchase that names a Cart goes to the port it always used.
 *
 * A refusal is a typed `INCONSISTENT_CURRENCY_POLICY` failure of this port, never a revision that a claim could be
 * compared with: no string a caller sends can equal a refusal. An owner that cannot answer fails the port as
 * unavailable. A purchase that names both a Cart and a candidate, or neither, is refused before any owner fact is read.
 */
import type { PurchasePurposeContextRequest } from '@app/commerce-customer-context-contracts/domain/purchase-purpose-context';
import { Effect, Match, Option } from 'effect';

import { InconsistentPurchaseCurrencyPolicy } from '../../shared/domain/purchase-currency-resolution.ts';
import { unavailablePurchaseCurrencyDependency } from '../../shared/domain/purchase-currency-dependency.ts';
import type { PurchaseCurrencyPurchasingContextPortService } from '../../shared/domain/purchase-currency-context-port.ts';
import type { PurchaseCurrencySubject } from '../../shared/domain/purchase-currency-resolution.ts';
import { candidateHolderPrincipalOf } from './purchase-candidate-binding.ts';
import type { WorkloadHolderVerification } from './purchase-candidate-binding.ts';
import type { PurchasePurposeContextAuthority } from './purchase-purpose-context.service.ts';

export const holderOf = (
  subject: PurchaseCurrencySubject,
  principalId: string | undefined,
): PurchasePurposeContextRequest['scope']['holder'] | undefined => {
  if (subject.kind === 'GUEST') {
    return {
      continuity: { guestEvidenceRef: subject.guestEvidenceRef, guestSessionRef: subject.guestSessionRef },
      kind: 'GUEST',
    };
  }
  if (principalId === undefined) {
    return undefined;
  }
  return {
    kind: 'PRINCIPAL',
    principalId,
    purchasingSubject:
      subject.authorizationSubject.kind === 'RETAIL'
        ? { kind: 'RETAIL_PROFILE', profileResourceId: subject.profileRef.resourceId }
        : { counterpartyResourceId: subject.authorizationSubject.counterpartyRef.resourceId, kind: 'COUNTERPARTY' },
  };
};

const unavailable = (reason: string) =>
  Effect.fail(unavailablePurchaseCurrencyDependency('purchasing_context_unavailable', reason));

/** The Cart-bound resolution this port defers to when a purchase names a stored Cart. */
interface CartBoundResolution {
  readonly resolveCurrent: PurchaseCurrencyPurchasingContextPortService['resolveCurrent'];
}

export const purchaseCurrencyPortForCandidates = (
  authority: PurchasePurposeContextAuthority,
  cartBound: CartBoundResolution,
  workload?: WorkloadHolderVerification,
): PurchaseCurrencyPurchasingContextPortService => ({
  resolveCurrent: Effect.fn('PurchaseCurrencyCandidates.resolveCurrent')(function* resolveCurrent(input) {
    const { claimedContext, claimedContextRevision, claimedSubject, scope } = input;
    const { candidateDigest, cartId } = claimedContext;
    if (candidateDigest === undefined) {
      return yield* cartBound.resolveCurrent(input);
    }
    if (cartId !== undefined) {
      return yield* Effect.fail(
        InconsistentPurchaseCurrencyPolicy.make({
          reason: 'A purchasing context names exactly one of an existing Cart and a pre-write candidate',
        }),
      );
    }
    // A signed-in holder is the Principal the sealed context states when the Storefront workload asks (E29 D2).
    const requestPrincipal = Option.fromNullishOr(scope.principalId);
    const holderPrincipal =
      claimedSubject.kind === 'GUEST' || Option.isNone(requestPrincipal)
        ? requestPrincipal
        : yield* candidateHolderPrincipalOf(claimedContextRevision, requestPrincipal.value, workload);
    const holder = holderOf(claimedSubject, Option.getOrUndefined(holderPrincipal));
    if (holder === undefined || (claimedContext.channelId !== 'B2C' && claimedContext.channelId !== 'B2B')) {
      return yield* unavailable('The purchase candidate context needs a verified Principal and a known Channel');
    }
    const verifying =
      claimedSubject.kind === 'GUEST' || workload === undefined || Option.isNone(holderPrincipal)
        ? authority
        : workload.authorityFor(holderPrincipal.value);
    return yield* verifying
      .verify({
        contextRef: claimedContextRevision,
        request: {
          candidateDigest,
          operation: claimedContext.candidateOperation ?? 'PREPARE',
          purpose: 'PURCHASE',
          scope: {
            channelId: claimedContext.channelId,
            holder,
            marketId: claimedContext.marketId,
            sellingLegalEntityId: claimedContext.sellingLegalEntityId,
            storefrontId: claimedContext.storefrontId,
            tenantId: claimedContext.tenantId,
          },
        },
      })
      .pipe(
        Effect.flatMap((outcome) =>
          Match.value(outcome).pipe(
            Match.tag('PURCHASE_CONTEXT_VERIFIED', () =>
              Effect.succeed({
                contextRevision: claimedContextRevision,
                purchasingContext: claimedContext,
                subject: claimedSubject,
              }),
            ),
            Match.tag('PURCHASE_CONTEXT_UNAVAILABLE', ({ reason }) =>
              unavailable(`The purchase-purpose context cannot currently be verified: ${reason}`),
            ),
            Match.orElse(() =>
              Effect.fail(
                InconsistentPurchaseCurrencyPolicy.make({
                  reason: 'The claimed purchasing context does not match the Current trusted context',
                }),
              ),
            ),
          ),
        ),
      );
  }),
});
