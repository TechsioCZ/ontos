/**
 * The Cart's commitment-evidence port over Customer Context's published `inventory-qualified-context` Read (E29 #1996,
 * #1935, H1094-02=B).
 *
 * The Order commitment source receives the context of one exact submitted revision plus a reference to the owner evidence
 * of the single Commerce producer. The Cart never states that evidence itself: it asks the producer, as a declared call,
 * for the exact purchase intent the customer's own purchasing context was issued for (the READ claim of that revision),
 * and releases the producer's `evidenceRef` only when the answer is Current and bound to the very scope of the Cart. A
 * refusal, an unavailable owner, a failed call or an answer for another Tenant, company, Channel, Market or Storefront is
 * `UNAVAILABLE`: never a positive context, never an invented reference, and never an approval, commitment or reservation.
 */
import { candidateDigestOf } from '@app/commerce-cart-contracts/domain/cart-candidate-verification';
import type { CartChangeCandidateMaterial } from '@app/commerce-cart-contracts/domain/cart-evaluation';
import type { CartScope } from '@app/commerce-cart-contracts/domain/cart-scope';
import type { CartRef } from '@app/commerce-cart-contracts/resources/cart';
import { InventoryQualifiedContextCurrentSchema } from '@app/commerce-customer-context-contracts/domain/inventory-qualified-context';
import { PurchasePurposeScopeSchema } from '@app/commerce-customer-context-contracts/domain/purchase-purpose-context';
import type {
  InventoryQualifiedContextRequest,
  InventoryQualifiedContextResponse,
} from '@app/commerce-customer-context-contracts/inventory-qualified-context';
import type { CallOutcome } from '@app/core-runtime/sdk';
import { callAnswer } from '@app/core-runtime/sdk';
import { Effect, Option, Schema } from 'effect';
import type { CommitmentEvidencePort } from './cart-handoff-ports.ts';
import { unavailableCommitmentEvidencePort } from './cart-handoff-ports.ts';

const toPurposeScope = Schema.decodeUnknownOption(PurchasePurposeScopeSchema);
const UNAVAILABLE = { status: 'UNAVAILABLE' } as const;

/** The customer's own READ proof of the exact revision: the claim every purchasing context of the handoff is bound to. */
export const heldReadMaterialOf = (
  scope: CartScope,
  target: { readonly cartRef: CartRef; readonly revision: number },
) =>
  ({
    base: { cartRef: target.cartRef, kind: 'OPEN_CART', revision: target.revision },
    change: { kind: 'READ' },
    operation: 'READ',
    scope,
    version: 'cart-change-candidate.v1',
  }) as const satisfies CartChangeCandidateMaterial;

/** Customer Context's Read as the declared call of the commitment context hands it over. */
export type InventoryQualifiedContextCall = (
  request: InventoryQualifiedContextRequest,
) => Effect.Effect<CallOutcome<InventoryQualifiedContextResponse>>;

/** A Current slice counts for this Cart only when it states the exact scope of the Cart, dimension by dimension. */
const isCurrentSlice = Schema.is(InventoryQualifiedContextCurrentSchema);
const statesScope = (slice: typeof InventoryQualifiedContextCurrentSchema.Type, scope: CartScope) =>
  slice.tenantId === scope.tenantId &&
  slice.channel === scope.channelId &&
  slice.commerceMarketRef.resourceId === scope.marketId &&
  slice.commerceMarketRef.tenantId === scope.tenantId &&
  slice.sellingLegalEntityRef.resourceId === scope.sellingLegalEntityId &&
  slice.sellingLegalEntityRef.tenantId === scope.tenantId &&
  slice.storefrontRef.appId === scope.storefrontId &&
  slice.storefrontRef.tenantId === scope.tenantId;

export const commitmentEvidencePortOf = (call: InventoryQualifiedContextCall | undefined): CommitmentEvidencePort =>
  call === undefined
    ? unavailableCommitmentEvidencePort
    : {
        issue: Effect.fn('CartCommitmentEvidencePort.issue')(function* issue(input) {
          const purposeScope = toPurposeScope(input.scope);
          if (Option.isNone(purposeScope)) {
            return UNAVAILABLE;
          }
          const candidateDigest = yield* candidateDigestOf(heldReadMaterialOf(input.scope, input)).pipe(Effect.option);
          if (Option.isNone(candidateDigest)) {
            return UNAVAILABLE;
          }
          const outcome = yield* call({
            contextRef: input.contextRef,
            request: {
              candidateDigest: candidateDigest.value,
              operation: 'READ',
              purpose: 'PURCHASE',
              scope: purposeScope.value,
            },
          });
          return Option.match(callAnswer(outcome), {
            onNone: () => UNAVAILABLE,
            onSome: (answer) =>
              isCurrentSlice(answer) && statesScope(answer, input.scope)
                ? ({ evidenceRef: answer.evidenceRef, status: 'ISSUED' } as const)
                : UNAVAILABLE,
          });
        }),
      };
