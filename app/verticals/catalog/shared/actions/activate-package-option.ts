import { Schema } from 'effect';

import { PackageDefinitionEvidenceRefsSchema, PackageDefinitionReasonSchema } from './package-definition-contract.ts';
import { PackageOptionTransitionPayloadSchema } from './package-option-contract.ts';

export const ActivatePackageOptionPayloadSchema = Schema.Struct({
  ...PackageOptionTransitionPayloadSchema.fields,
  /**
   * The operator's evidence that the packaging is itself part of a different requested item, which the same number of
   * loose pieces does not satisfy. Without both members the Option is not activated.
   */
  evidenceRefs: Schema.optionalKey(PackageDefinitionEvidenceRefsSchema),
  reason: Schema.optionalKey(PackageDefinitionReasonSchema),
});
export type ActivatePackageOptionPayload = typeof ActivatePackageOptionPayloadSchema.Type;
export { PackageOptionTransitionResultSchema as ActivatePackageOptionResultSchema } from './package-option-contract.ts';
