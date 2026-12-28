import { guestPurchaseRefOf } from '@app/tax-contracts/domain/guest-purchase-binding';
import { Effect, Schema } from 'effect';
import { purchaseBindingInput } from '../unit/tax-domain-fixtures.ts';

export const candidateDigest = 'a'.repeat(64);
export const termsRef = `pricing:terms:${'b'.repeat(64)}`;
export const guestSessionRef = 'ccc:guest-session:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
export const principalOfProfile = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
export const retailProfileId = 'retail-1';
export const counterpartyResourceId = 'counterparty-1';

export const KindSchema = Schema.Literals(['COUNTERPARTY', 'GUEST', 'RETAIL']);
export type Kind = typeof KindSchema.Type;

/** Bind the TAX request to exactly the subject that the Pricing fixture verifies. */
export const purchaseOf = Effect.fn('PurchasePurposeFixture.purchase')(function* purchase(
  tenantId: string,
  sellingLegalEntityRef: string,
  kind: Kind,
) {
  const base = {
    pricingResultRef: { pricingResultId: termsRef, revision: 1 },
    purchaseCandidateRef: candidateDigest,
    sellingLegalEntityRef,
    tenantId,
  };
  if (kind === 'GUEST') {
    const guestPurchaseRef = yield* guestPurchaseRefOf({ guestSessionRef, sellingLegalEntityRef, tenantId }).pipe(
      Effect.orDie,
    );
    return purchaseBindingInput(['o1'], { ...base, purchasingSubject: { _tag: 'GUEST', guestPurchaseRef } });
  }
  return purchaseBindingInput(['o1'], {
    ...base,
    purchasingSubject:
      kind === 'COUNTERPARTY'
        ? { _tag: 'COUNTERPARTY', counterpartyRef: counterpartyResourceId }
        : { _tag: 'RETAIL_CUSTOMER', purchasingSubjectRef: retailProfileId },
  });
});
