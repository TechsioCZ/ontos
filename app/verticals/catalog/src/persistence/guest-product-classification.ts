import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { Effect } from 'effect';

import { assortmentProductClassificationV1SourceForScope } from './assortment-product-classification-v1.ts';
import { readDiscoveryClassificationBasis } from './catalog-search-classifications.ts';

export const guestProductClassificationForScope = (transaction: ScopedTransactionExecutor, scope: OperationalScope) =>
  Effect.succeed({
    fence: () => readDiscoveryClassificationBasis(transaction),
    product: assortmentProductClassificationV1SourceForScope(transaction, scope, true),
  });

export type GuestProductClassificationBinding = Effect.Success<ReturnType<typeof guestProductClassificationForScope>>;
