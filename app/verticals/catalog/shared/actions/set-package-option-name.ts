import { CatalogRevisionNumberSchema } from '@app/catalog-selection-contracts/catalog-resource-reference';
import { Schema } from 'effect';

import { CatalogLocaleSchema } from '../domain/product-descriptive-facts.ts';
import { PackageDefinitionRefSchema } from '../resources/package-definition.ts';
import { PackageDefinitionEvidenceRefsSchema, PackageDefinitionReasonSchema } from './package-definition-contract.ts';

export const SetPackageOptionNamePayloadSchema = Schema.Struct({
  definitionRef: PackageDefinitionRefSchema,
  evidenceRefs: PackageDefinitionEvidenceRefsSchema,
  /** The content revision of the pack the statement is about; other content needs a statement of its own. */
  expectedContentRevision: CatalogRevisionNumberSchema,
  /** The revision of the statement being replaced; absent for the first statement about that content. */
  expectedCurrentRevision: Schema.optionalKey(CatalogRevisionNumberSchema),
  locale: CatalogLocaleSchema,
  /** What the pack is called in this language, apart from the Variant sold on its own. */
  name: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(240), Schema.isTrimmed()),
  reason: PackageDefinitionReasonSchema,
});
export type SetPackageOptionNamePayload = typeof SetPackageOptionNamePayloadSchema.Type;

export const SetPackageOptionNameResultSchema = Schema.Struct({
  definitionRef: PackageDefinitionRefSchema,
  locale: SetPackageOptionNamePayloadSchema.fields.locale,
  name: SetPackageOptionNamePayloadSchema.fields.name,
  revision: CatalogRevisionNumberSchema,
});
export type SetPackageOptionNameResult = typeof SetPackageOptionNameResultSchema.Type;

export class PackageOptionNameActionError extends Schema.TaggedError<PackageOptionNameActionError>()(
  'PackageOptionNameActionError',
  {
    code: Schema.Literals([
      'package_option_name_not_found',
      'package_option_name_stale',
      'package_option_name_unavailable',
    ]),
    reason: Schema.String,
  },
) {}
