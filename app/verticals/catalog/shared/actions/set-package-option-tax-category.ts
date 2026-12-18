import { CatalogRevisionNumberSchema } from '@app/catalog-selection-contracts/catalog-resource-reference';
import { Schema } from 'effect';

import { PackageDefinitionRefSchema } from '../resources/package-definition.ts';
import { PackageDefinitionEvidenceRefsSchema, PackageDefinitionReasonSchema } from './package-definition-contract.ts';

export const SetPackageOptionTaxCategoryPayloadSchema = Schema.Struct({
  /** The category of the pack itself, stated by the operator; a Variant's category says nothing about its packs. */
  category: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(200), Schema.isTrimmed()),
  definitionRef: PackageDefinitionRefSchema,
  evidenceRefs: PackageDefinitionEvidenceRefsSchema,
  /** The content revision of the pack the statement is about; other content needs a statement of its own. */
  expectedContentRevision: CatalogRevisionNumberSchema,
  /** The revision of the statement being replaced; absent for the first statement about that content. */
  expectedCurrentRevision: Schema.optionalKey(CatalogRevisionNumberSchema),
  reason: PackageDefinitionReasonSchema,
});
export type SetPackageOptionTaxCategoryPayload = typeof SetPackageOptionTaxCategoryPayloadSchema.Type;

export const SetPackageOptionTaxCategoryResultSchema = Schema.Struct({
  category: SetPackageOptionTaxCategoryPayloadSchema.fields.category,
  definitionRef: PackageDefinitionRefSchema,
  revision: CatalogRevisionNumberSchema,
});
export type SetPackageOptionTaxCategoryResult = typeof SetPackageOptionTaxCategoryResultSchema.Type;

export class PackageOptionTaxCategoryActionError extends Schema.TaggedError<PackageOptionTaxCategoryActionError>()(
  'PackageOptionTaxCategoryActionError',
  {
    code: Schema.Literals([
      'package_option_tax_category_not_found',
      'package_option_tax_category_stale',
      'package_option_tax_category_unavailable',
    ]),
    reason: Schema.String,
  },
) {}
