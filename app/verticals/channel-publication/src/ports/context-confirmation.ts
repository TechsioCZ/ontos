import { Option, Predicate, Schema } from 'effect';

import { ContextDimensionSchema } from '../domain/context.ts';
import type { ContextDimension, ContextEvidence } from '../domain/context.ts';
import { ownerOutcome } from './outcomes.ts';

/*
 * How an owner confirms one dimension of a Publication Context (#1720, #1722). The owner's answer names the exact value
 * it verified; the evidence of the answer (its owner, reference, contract version and bound) is the ordinary owner
 * evidence of every port. `toContextEvidence` joins the two into the statement `verifyContext` weighs, so a declared
 * context becomes verified only through a port and never from a default.
 */

const VerifiedValueSchema = Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(2000));

/** The confirmed value of exactly one dimension; the dimension a port may answer is fixed by its method. */
export const contextConfirmationOutcome = <Dimension extends ContextDimension>(dimension: Dimension) =>
  ownerOutcome(Schema.Struct({ dimension: Schema.Literal(dimension), verifiedValue: VerifiedValueSchema }));

const ConfirmationOutcomeSchema = ownerOutcome(
  Schema.Struct({ dimension: ContextDimensionSchema, verifiedValue: VerifiedValueSchema }),
);
type ConfirmationOutcome = typeof ConfirmationOutcomeSchema.Type;

/** The context evidence a usable confirmation gives; none for an absent, unverifiable or refused answer. */
export const toContextEvidence = (outcome: ConfirmationOutcome): Option.Option<ContextEvidence> => {
  if (!Predicate.isTagged(outcome, 'Usable')) {
    return Option.none();
  }
  const { evidence, value } = outcome;
  const confirmed: ContextEvidence = {
    contractVersion: evidence.contractVersion,
    dimension: value.dimension,
    observedAt: evidence.observedAt,
    owner: evidence.owner,
    reference: evidence.reference,
    verifiedValue: value.verifiedValue,
  };
  return Option.some(evidence.validUntil === undefined ? confirmed : { ...confirmed, validUntil: evidence.validUntil });
};
