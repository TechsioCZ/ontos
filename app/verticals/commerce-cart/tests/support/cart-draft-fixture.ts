import { CartDraftSchema } from '@app/commerce-cart-contracts/domain/cart-draft';
import { CartOwnerVerdictSchema } from '@app/commerce-cart-contracts/domain/cart-evaluation';
import { CartHolderSchema } from '@app/commerce-cart-contracts/domain/cart-scope';
import { CartRefSchema } from '@app/commerce-cart-contracts/resources/cart';
import { Schema } from 'effect';

export const tenantId = '10000000-0000-4000-8000-000000000001';
export const legalEntityId = '30000000-0000-4000-8000-000000000001';
export const principalId = '20000000-0000-4000-8000-000000000001';
export const cartId = '40000000-0000-4000-8000-000000000001';
const ref = (resourceType: string, resourceId: string) => ({
  moduleId: 'commerce.catalog',
  resourceId,
  resourceType,
  tenantId,
});
export const unitRef = ref('commerce.catalog.product-unit', '66666666-6666-4666-8666-666666666666');
export const selectionOf = (variant: string) => ({
  productRef: ref('commerce.catalog.product', '55555555-5555-4555-8555-555555555555'),
  variantRef: ref('commerce.catalog.variant', variant),
});
export const variantA = '77777777-7777-4777-8777-777777777771';

export interface EntryFixture {
  readonly amount: string;
  readonly preparedTo?: string;
  readonly selectionId: string;
  readonly variant?: string;
}

const preparationOf = (entry: EntryFixture) => ({
  changed: entry.preparedTo !== entry.amount,
  equivalentSelectionKey: 'key',
  notice: entry.preparedTo === entry.amount ? null : 'ROUNDED',
  ownerRevision: 'rev-1',
  purpose: 'CART_VALIDATION',
  requestedAmount: entry.amount,
  resultingAmount: entry.preparedTo,
  rounding: 'UP',
  step: '1',
  unitRef,
  unitRuleRevision: 1,
});

/** An OPEN (or CLOSED) Cart draft at one revision with the given occurrences. */
export const draftOf = (
  entries: readonly EntryFixture[],
  options: { readonly guest?: boolean; readonly revision?: number; readonly status?: 'CLOSED' | 'OPEN' } = {},
) => {
  const revision = options.revision ?? 1;
  const revisionId = `50000000-0000-4000-8000-${String(revision).padStart(12, '0')}`;
  const cartRef = { moduleId: 'commerce.cart', resourceId: cartId, resourceType: 'commerce.cart.cart', tenantId };
  const holder =
    options.guest === true
      ? { guestHolder: { guestEvidenceRef: 'evidence-1', guestSessionRef: 'session-1' } }
      : { preparationPrincipalId: principalId };
  const encodedEntries = entries.map((entry) => {
    const base = {
      originRevisionId: revisionId,
      quantity: { amount: entry.amount, unitRef },
      selection: selectionOf(entry.variant ?? variantA),
      selectionId: entry.selectionId,
      sourceActionInvocationId: '90000000-0000-4000-8000-000000000001',
    };
    const held = options.guest === true ? base : { ...base, createdByPrincipalId: principalId };
    return entry.preparedTo === undefined ? held : { ...held, preparation: preparationOf(entry) };
  });
  return Schema.decodeUnknownSync(CartDraftSchema)({
    cartRef,
    createdAt: '2026-12-01T10:00:00.000Z',
    entries: encodedEntries,
    ...holder,
    intendedContext: { legalEntityId, verification: 'UNVERIFIED_PREPARATION' },
    legalEntityId,
    recordedAt: '2026-12-01T10:00:00.000Z',
    revisionRef: { resourceRef: cartRef, revision, revisionId },
    status: options.status ?? 'OPEN',
  });
};
export const occ1 = 'a0000000-0000-4000-8000-000000000001';
export const occ2 = 'a0000000-0000-4000-8000-000000000002';

export const cartRefValue = Schema.decodeUnknownSync(CartRefSchema)({
  moduleId: 'commerce.cart',
  resourceId: cartId,
  resourceType: 'commerce.cart.cart',
  tenantId,
});
export const retailHolder = Schema.decodeUnknownSync(CartHolderSchema)({
  kind: 'PRINCIPAL',
  principalId,
  purchasingSubject: { kind: 'RETAIL_PROFILE', profileResourceId: 'profile-1' },
});
export const counterpartyHolder = Schema.decodeUnknownSync(CartHolderSchema)({
  kind: 'PRINCIPAL',
  principalId,
  purchasingSubject: { counterpartyResourceId: 'counterparty-1', kind: 'COUNTERPARTY' },
});
export const guestHolder = Schema.decodeUnknownSync(CartHolderSchema)({
  continuity: { guestEvidenceRef: 'evidence-1', guestSessionRef: 'session-1' },
  kind: 'GUEST',
});
export const verdictsOf = Schema.decodeUnknownSync(Schema.Array(CartOwnerVerdictSchema));
