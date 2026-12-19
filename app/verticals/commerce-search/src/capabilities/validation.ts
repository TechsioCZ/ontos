import { Schema } from 'effect';

import { CapabilityKeySchema } from '../../shared/configuration/capabilities.ts';
import type { CommerceSearchCapabilityStates } from '../../shared/configuration/capabilities.ts';

/** One effective value (addressed by its leaf path) that needs an installed capability. */
export const CapabilityRequirementSchema = Schema.Struct({
  capability: CapabilityKeySchema,
  path: Schema.NonEmptyArray(Schema.String),
});
export type CapabilityRequirement = typeof CapabilityRequirementSchema.Type;

const capabilityNotInstalled = 'CAPABILITY_NOT_INSTALLED';
const blockedOutcome = 'BLOCKED';

export const CapabilityProblemSchema = Schema.Struct({
  capability: CapabilityKeySchema,
  code: Schema.Literal(capabilityNotInstalled),
  path: Schema.NonEmptyArray(Schema.String),
});
export type CapabilityProblem = typeof CapabilityProblemSchema.Type;

export const CapabilityValidationSchema = Schema.Union([
  Schema.Struct({ outcome: Schema.Literal('READY') }),
  Schema.Struct({ outcome: Schema.Literal(blockedOutcome), problems: Schema.NonEmptyArray(CapabilityProblemSchema) }),
]);
export type CapabilityValidation = typeof CapabilityValidationSchema.Type;

/**
 * Blocks every requirement whose capability is not installed, one problem per requirement in the
 * given order. It only reports: no effective value is rewritten, clamped or switched off here.
 */
export const validateCapabilityRequirements = (
  states: CommerceSearchCapabilityStates,
  requirements: readonly CapabilityRequirement[],
): CapabilityValidation => {
  const problems = requirements.flatMap((requirement): readonly CapabilityProblem[] =>
    states[requirement.capability].kind === 'not_installed'
      ? [{ capability: requirement.capability, code: capabilityNotInstalled, path: requirement.path }]
      : [],
  );
  const [first, ...rest] = problems;
  return first === undefined ? { outcome: 'READY' } : { outcome: blockedOutcome, problems: [first, ...rest] };
};
