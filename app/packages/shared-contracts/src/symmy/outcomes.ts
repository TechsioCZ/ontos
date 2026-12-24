import { OntosModuleIdSchema } from '@app/core-runtime/modules/module-id';
import { Schema } from 'effect';

import {
  SymmyAdmissionRefusalSchema,
  SymmyRowRefusalReasonSchema,
  SymmyStockInputRefusalSchema,
} from './admission-refusal.ts';
import { SymmyEffectIdSchema } from './identity.ts';

const acceptedStatus = Schema.Literals(['accepted_change', 'accepted_no_change']);
const isAcceptedStatus = Schema.is(acceptedStatus);

const acceptedEffect = Schema.Struct({
  effectId: SymmyEffectIdSchema,
  owner: OntosModuleIdSchema,
  status: acceptedStatus,
});

// A duplicate represents replay of a verified accepted receipt. Rejections and uncertainty retain their original status.
const duplicateEffect = Schema.Struct({
  effectId: SymmyEffectIdSchema,
  originalStatus: acceptedStatus,
  owner: OntosModuleIdSchema,
  status: Schema.Literal('duplicate'),
});

const partRefusalReason = Schema.Union([SymmyAdmissionRefusalSchema, SymmyStockInputRefusalSchema]);

const rejectedEffect = Schema.Struct({
  effectId: Schema.optionalKey(SymmyEffectIdSchema),
  owner: OntosModuleIdSchema,
  /**
   * The fixed code of the refusal, when OntOS refused the item before its owner was asked to write it: alone, or with
   * the whole part of a request it was in. An effect its own owner refused names none.
   */
  reason: Schema.optionalKey(Schema.Union([...partRefusalReason.members, SymmyRowRefusalReasonSchema])),
  status: Schema.Literals(['stale', 'unresolved', 'ambiguous', 'denied', 'conflict', 'unavailable', 'invalid']),
});

const unsupportedEffect = Schema.Struct({
  branchId: Schema.optionalKey(Schema.String.check(Schema.isUUID()).pipe(Schema.brand('SymmyUnsupportedBranchId'))),
  branchKind: Schema.optionalKey(
    Schema.Literals([
      'CategoryHint',
      'AttributeHint',
      'MediaHint',
      'VariantUpdateHint',
      'DescriptiveHint',
      'ClassificationHint',
      'VariantUnitHint',
      'PriceHint',
      'StockProvisioningHint',
      'IdentifierHint',
      'CustomerHint',
    ]),
  ),
  owner: OntosModuleIdSchema,
  reason: Schema.Literals(['missing_context', 'unsupported_meaning', 'owner_not_activated']),
  status: Schema.Literal('unsupported'),
});

const indeterminateEffect = Schema.Struct({
  effectId: SymmyEffectIdSchema,
  owner: OntosModuleIdSchema,
  status: Schema.Literal('indeterminate'),
});

const progressingEffect = Schema.Struct({
  effectId: SymmyEffectIdSchema,
  owner: OntosModuleIdSchema,
  status: Schema.Literals(['waiting', 'executing']),
});

/** Safe outcomes contain opaque integration IDs and fixed codes, never owner-private values or source records. */
export const SymmyEffectOutcomeSchema = Schema.Union([
  acceptedEffect,
  duplicateEffect,
  rejectedEffect,
  unsupportedEffect,
  indeterminateEffect,
  progressingEffect,
]);

export const SymmyItemOutcomeSchema = Schema.Struct({
  effects: Schema.NonEmptyArray(SymmyEffectOutcomeSchema),
  itemId: Schema.String.check(Schema.isUUID()).pipe(Schema.brand('SymmyItemId')),
});
export type SymmyItemOutcome = typeof SymmyItemOutcomeSchema.Type;

/**
 * Why a part of a request was refused for good: a status and a fixed code of the item outcomes, and nothing else. It
 * never carries a value of the request or an owner's text.
 */
export const SymmyPartRefusalSchema = Schema.Struct({
  reason: Schema.optionalKey(partRefusalReason),
  status: Schema.Literals(['conflict', 'denied', 'invalid']),
}).check(
  Schema.makeFilter(({ reason, status }) => status !== 'denied' || reason !== undefined || 'A denial names its reason'),
);
export type SymmyPartRefusal = typeof SymmyPartRefusalSchema.Type;

const refusingOwner = OntosModuleIdSchema.make('integration.symmy');

/**
 * The outcomes of the rows of a refused part, in row order: each not accepted, with the refusal of its part. `partId`
 * is the UUID of the part; an item id keeps its version and variant and numbers the row in its last field.
 */
export const symmyRefusedItems = (
  partId: string,
  rows: number,
  refusal: SymmyPartRefusal,
): readonly SymmyItemOutcome[] =>
  Array.from({ length: rows }, (_, index) => ({
    effects: [{ ...refusal, owner: refusingOwner }],
    itemId: SymmyItemOutcomeSchema.fields.itemId.make(`${partId.slice(0, 24)}${index.toString(16).padStart(12, '0')}`),
  }));

export const decodeSymmyItemOutcome = Schema.decodeUnknownEffect(SymmyItemOutcomeSchema, {
  onExcessProperty: 'error',
});

export const summarizeSymmyItemOutcome = (item: SymmyItemOutcome): 'accepted' | 'partial' | 'not_accepted' => {
  const acceptedCount = item.effects.filter(
    (effect) => effect.status === 'duplicate' || isAcceptedStatus(effect.status),
  ).length;
  if (acceptedCount === item.effects.length) {
    return 'accepted';
  }
  return acceptedCount > 0 ? 'partial' : 'not_accepted';
};
