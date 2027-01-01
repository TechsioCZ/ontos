// The stored homepage sections of one company (#2466): what staff configure and the resolver reads.
import { HomepageSectionIdSchema } from '@app/merchandise-storefront-contracts/homepage-sections/configuration';
import type { ManageHomepageSectionsCommand } from '@app/merchandise-storefront-contracts/homepage-sections/management';
import { OperationContextUnavailable } from '@app/core-runtime';
import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { Effect, Schema } from 'effect';
import { applyHomepageSectionsCommand } from './commands.ts';

export { loadHomepageSections, manualVariantsOf } from './sections.ts';
export { findHomepageSectionVariants, loadHomepageSectionVariants } from './variants.ts';

const sectionIdOf = Schema.decodeEffect(HomepageSectionIdSchema);

export const homepageSectionsService = Effect.fn('Merchandise.homepageSectionsService')(
  function* homepageSectionsService(transaction: ScopedTransactionExecutor, scope: OperationalScope) {
    const { legalEntityId, tenantId } = scope;
    if (legalEntityId === undefined || transaction.scope.legalEntityId !== legalEntityId) {
      return yield* new OperationContextUnavailable({
        code: 'operation_context_unavailable',
        reason: 'A scoped company transaction is required',
      });
    }
    return {
      /** A section the command adds takes the id of the Action's invocation. */
      apply: (command: ManageHomepageSectionsCommand, actionInvocationId: string) =>
        sectionIdOf(actionInvocationId).pipe(
          Effect.orDie,
          Effect.flatMap((newId) =>
            applyHomepageSectionsCommand(transaction, { legalEntityId, tenantId }, command, newId),
          ),
        ),
    };
  },
);
