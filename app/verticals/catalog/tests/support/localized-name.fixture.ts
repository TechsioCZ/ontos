/*
 * A Product's name in one further locale, written by Catalog's own localized-facts persistence: the producer of
 * `produceCatalogSelection` names a Product in `en` only.
 */
import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { Effect } from 'effect';

import { localizedProductFactsPersistenceForScope } from '../../src/persistence/localized-product-facts-persistence.ts';

export const nameProductInLocale = Effect.fn('LocalizedName.name')(function* name(
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
  input: {
    readonly actionInvocationId: string;
    readonly locale: string;
    readonly name: string;
    readonly principalId: string;
    readonly productId: string;
  },
) {
  return yield* localizedProductFactsPersistenceForScope(transaction, scope).changeProduct({
    actionInvocationId: input.actionInvocationId,
    evidenceRefs: ['fixture:d25:localized-name'],
    expectedRevision: 0,
    locale: input.locale,
    principalId: input.principalId,
    productRef: {
      moduleId: 'commerce.catalog',
      resourceId: input.productId,
      resourceType: 'commerce.catalog.product',
      tenantId: scope.tenantId,
    },
    reason: 'Name a storefront fixture Product in the locales its storefronts read',
    value: { facts: { name: input.name }, kind: 'SET' },
  });
});
