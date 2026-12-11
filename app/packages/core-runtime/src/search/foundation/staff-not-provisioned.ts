import { Schema } from 'effect';

import { CoreSearchStaffUnitSchema } from './contracts.ts';

/**
 * The typed refusal of a staff write or epoch command before Core provisioned what it addresses:
 * the tenant's OntOS Search corpus scope (no `unit`), or the unit row of the written unit under the
 * registration the writer was deployed with (`unit`): a unit provisioned under another registration
 * fingerprint is another incarnation and is not provisioned for this writer. Core provisions both
 * when it reconciles the contributing module for the tenant (`provisionOntosSearchStaffCorpus`),
 * never on a business write; the owner surfaces this refusal to the operator and never treats it as
 * an applied or skipped write.
 */
export class CoreSearchStaffNotProvisioned extends Schema.TaggedError<CoreSearchStaffNotProvisioned>()(
  'CoreSearchStaffNotProvisioned',
  {
    code: Schema.Literal('core_search_staff_not_provisioned'),
    reason: Schema.String,
    unit: Schema.optionalKey(CoreSearchStaffUnitSchema),
  },
) {}
