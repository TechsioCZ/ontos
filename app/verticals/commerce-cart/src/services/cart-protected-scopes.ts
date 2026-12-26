import type { CartProtectedScope } from '@app/commerce-cart-contracts/domain/cart-lifecycle';

/**
 * The scopes whose minimal content must stay while the Cart has a Final Cart Candidate (E29 #1993): the candidate is
 * recovered from them. The lifecycle sequence and the Privacy measure worker both read it, so one list decides.
 */
export const FINAL_CANDIDATE_PROTECTED_SCOPES: readonly CartProtectedScope[] = Object.freeze([
  { because: 'FINAL_CANDIDATE_RECOVERY', scope: 'ENCODED_CART' },
  { because: 'FINAL_CANDIDATE_RECOVERY', scope: 'SELECTION_HISTORY' },
]);
