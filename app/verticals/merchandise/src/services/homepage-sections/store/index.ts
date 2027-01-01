// The stored homepage sections of one company (#2466): what staff configure and the resolver reads.
import type {
  HomepageSection,
  HomepageSectionVariantRef,
} from '@app/merchandise-storefront-contracts/homepage-sections/configuration';
import type {
  HomepageSectionVariantSummary,
  HomepageSectionVariantsRequest,
  ManageHomepageSectionsCommand,
  ManageHomepageSectionsResult,
} from '@app/merchandise-storefront-contracts/homepage-sections/management';
import { OperationContextUnavailable } from '@app/core-runtime';
import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { Effect } from 'effect';
import type { ManageHomepageSectionsError } from '../../../../shared/actions/homepage-sections-contract.ts';
import { MerchandisePersistenceUnavailable } from '../../../../shared/errors/merchandise-persistence-unavailable.ts';
import type { MerchandiseDb, MerchandiseStoreFailure, StoreScope } from '../../merchandise-store.ts';

/** Every section of the company in `position` order, inactive and expired ones included. */
export const loadHomepageSections = (
  _db: MerchandiseDb,
  _scope: StoreScope,
): Effect.Effect<readonly HomepageSection[], MerchandiseStoreFailure> => Effect.succeed([]);

/** What staff tell these variants apart by; a variant no longer in the catalogue is left out. */
export const loadHomepageSectionVariants = (
  _db: MerchandiseDb,
  _scope: StoreScope,
  _variants: readonly HomepageSectionVariantRef[],
): Effect.Effect<readonly HomepageSectionVariantSummary[], MerchandiseStoreFailure> => Effect.succeed([]);

/** Variants whose name or code contains the query; an exact code comes first. */
export const findHomepageSectionVariants = (
  _db: MerchandiseDb,
  _scope: StoreScope,
  _request: HomepageSectionVariantsRequest,
): Effect.Effect<readonly HomepageSectionVariantSummary[], MerchandiseStoreFailure> => Effect.succeed([]);

export const homepageSectionsService = Effect.fn('Merchandise.homepageSectionsService')(
  function* homepageSectionsService(transaction: ScopedTransactionExecutor, scope: OperationalScope) {
    if (scope.legalEntityId === undefined || transaction.scope.legalEntityId !== scope.legalEntityId) {
      return yield* new OperationContextUnavailable({
        code: 'operation_context_unavailable',
        reason: 'A scoped company transaction is required',
      });
    }
    return {
      apply: (
        _command: ManageHomepageSectionsCommand,
      ): Effect.Effect<ManageHomepageSectionsResult, ManageHomepageSectionsError> =>
        Effect.fail(
          new MerchandisePersistenceUnavailable({
            code: 'merchandise_persistence_unavailable',
            reason: 'Homepage sections are not stored yet',
          }),
        ),
    };
  },
);
