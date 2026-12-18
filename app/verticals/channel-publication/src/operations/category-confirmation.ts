import { Context, Effect, Layer, Schema } from 'effect';

import { capabilityMissing, ownerOutcome } from '../ports/outcomes.ts';

/*
 * Whether a Catalog category a Tenant wants to map is one the Catalog knows (#1732, #1743). A mapping names a real
 * Catalog category and never changes the Catalog's classification. The Catalog contract is not delivered, so
 * production answers `CAPABILITY_MISSING` and no new mapping is accepted; removing one needs no owner.
 */

const CategoryConfirmationOutcomeSchema = ownerOutcome(Schema.Literal('KNOWN'));
type CategoryConfirmationOutcome = typeof CategoryConfirmationOutcomeSchema.Type;

export class CatalogCategoryConfirmationPort extends Context.Service<
  CatalogCategoryConfirmationPort,
  { readonly confirmCategory: (categoryId: string) => Effect.Effect<CategoryConfirmationOutcome> }
>()('@app/channel-publication/operations/category-confirmation/CatalogCategoryConfirmationPort') {}

export const CatalogCategoryConfirmationPortUnavailable = Layer.succeed(CatalogCategoryConfirmationPort, {
  confirmCategory: () => Effect.succeed(capabilityMissing('CatalogCategoryConfirmationPort.confirmCategory')),
});
