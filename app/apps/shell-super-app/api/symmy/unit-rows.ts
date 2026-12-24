import { OntosModuleIdSchema } from '@app/core-runtime/modules/module-id';
import { SymmyItemOutcomeSchema, SymmyRowRefusalReasonSchema } from '@app/shared-contracts/symmy';
import type { SymmyItemOutcome } from '@app/shared-contracts/symmy';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';

import { Array as EffectArray, Schema } from 'effect';

/** Why one row of a unit is not admitted while its other rows are: a fixed code and never an owner's text. */
export interface SymmyRowRefusal {
  readonly reason: typeof SymmyRowRefusalReasonSchema.Type;
  readonly status: 'ambiguous' | 'denied' | 'unresolved';
}
/** The refused rows of one unit by their index in it. */
export type SymmyRefusedRows = ReadonlyMap<number, SymmyRowRefusal>;
type UnitItems = EffectArray.NonEmptyReadonlyArray<SymmyItemOutcome>;

const refusingOwner = OntosModuleIdSchema.make('integration.symmy');
const refusedEffects = (refusal: SymmyRowRefusal): SymmyItemOutcome['effects'] => [
  { ...refusal, owner: refusingOwner },
];

export const symmyDigestOf = (text: string): string => bytesToHex(sha256(utf8ToBytes(text)));

/** A UUID that is always the same for one unit key, so a repeated request names its refused rows as before. */
export const symmyUnitIdOf = (idempotencyKey: string): string => {
  const digest = symmyDigestOf(idempotencyKey);
  return [
    digest.slice(0, 8),
    digest.slice(8, 12),
    `5${digest.slice(12, 15)}`,
    `8${digest.slice(15, 18)}`,
    digest.slice(18, 30),
  ].join('-');
};

/** The answer of a unit no row of which can be admitted: its rows, and no admission behind them. */
export const symmyRefusedUnitItems = (
  idempotencyKey: string,
  refusals: EffectArray.NonEmptyReadonlyArray<SymmyRowRefusal>,
): UnitItems => {
  const unitId = symmyUnitIdOf(idempotencyKey);
  return EffectArray.map<typeof refusals, SymmyItemOutcome>((refusal, index) => ({
    effects: refusedEffects(refusal),
    itemId: SymmyItemOutcomeSchema.fields.itemId.make(`${unitId.slice(0, 24)}${index.toString(16).padStart(12, '0')}`),
  }))(refusals);
};

const isRowRefusalReason = Schema.is(SymmyRowRefusalReasonSchema);
/** Whether the Shell refused this row itself, so that no admission holds an effect of it. */
export const isSymmyRefusedRow = ({ effects }: SymmyItemOutcome): boolean =>
  effects.every((effect) => 'reason' in effect && isRowRefusalReason(effect.reason));

/**
 * Whether the admission that answered holds this row without an effect, because its owner could not resolve the row
 * when the unit was admitted (`unresolvedRows` of the admission).
 */
export const isSymmyUnresolvedRow = ({ effects }: SymmyItemOutcome): boolean =>
  effects.every(
    (effect) =>
      effect.status === 'unsupported' &&
      (effect.branchKind === 'StockProvisioningHint' || effect.branchKind === 'CustomerHint'),
  );

/**
 * Names the refusal of each row the admission holds without an effect. When another attempt won the admission and left
 * out a row this one resolved, the answer stays as it is: its unresolved rows are then admitted together, as every
 * later attempt will admit them.
 */
export const nameSymmyRefusedRows = (items: UnitItems, refused: SymmyRefusedRows): UnitItems => {
  if (items.some((item, index) => isSymmyUnresolvedRow(item) && !refused.has(index))) {
    return items;
  }
  return EffectArray.map<UnitItems, SymmyItemOutcome>((item, index) => {
    const refusal = refused.get(index);
    return refusal !== undefined && isSymmyUnresolvedRow(item) ? { ...item, effects: refusedEffects(refusal) } : item;
  })(items);
};
