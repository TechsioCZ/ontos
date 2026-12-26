/**
 * How one source line of a repeat is resolved for today (E29 #1976): Catalog's equivalence of the historical selection
 * with a native one, then Catalog's own Quantity Normalization with both quantities. The same resolution runs where the
 * Cart verifies the owner evidence of a repeat and where it writes the Cart, so both name the same occurrences, and a
 * line that did not resolve is a reported skip with one reason, never a silent change and never a guess by name.
 */
import { ProductUnitRefSchema } from '@app/catalog-selection-contracts';
import {
  cartRepeatCandidateDigestOf,
  newOccurrenceIdsOf,
  repeatLinesDigestOf,
} from '@app/commerce-cart-contracts/domain/cart-candidate-verification';
import type { CartScope } from '@app/commerce-cart-contracts/domain/cart-scope';
import type { CartOwnerVerdict } from '@app/commerce-cart-contracts/domain/cart-evaluation';
import { encodeCartRepeatCandidateMaterial, repeatSkipReasonOf } from '@app/commerce-cart-contracts/domain/cart-repeat';
import type {
  RepeatHistoricalLine,
  RepeatLineResult,
  RepeatPurchaseIntent,
  RepeatResolvedLine,
  RepeatSkipReason,
} from '@app/commerce-cart-contracts/domain/cart-repeat';
import { Effect, Option, Schema } from 'effect';
import { amountIsSame, assessCatalogPreparation } from './cart-candidate.ts';
import type { ProjectedOccurrence } from './cart-candidate.ts';
import type { HistoricalSelectionAnswer, HistoricalSelectionPort } from './cart-handoff-ports.ts';
import type { CartOwnerPortSet } from './cart-owner-ports.ts';

const decodeUnit = Schema.decodeUnknownOption(ProductUnitRefSchema);

export type RepeatableLine = Extract<RepeatHistoricalLine, { status: 'REPEATABLE' }>;

/** The reason one owner verdict on a single line is reported with; an unproven condition is never "not purchasable". */
export const skipReasonOfVerdict = (verdict: CartOwnerVerdict): RepeatSkipReason => {
  if (verdict.outcome === 'UNVERIFIABLE') {
    return 'CURRENT_RULE_UNAVAILABLE';
  }
  if (verdict.outcome === 'CURRENT') {
    return 'SOURCE_NOT_REPEATABLE';
  }
  if (verdict.reason === 'QUANTITY_INVALID' || verdict.reason === 'QUANTITY_RULE_VIOLATED') {
    return 'QUANTITY_RULE_CONFLICT';
  }
  return verdict.reason === 'SELECTION_INVALID' || verdict.reason === 'SELECTION_CHANGED'
    ? 'SELECTION_NOT_EQUIVALENT'
    : 'NOT_PURCHASABLE';
};

export const skipReasonOfAnswer = (
  answer: Exclude<HistoricalSelectionAnswer, { status: 'EQUIVALENT' }> | undefined,
): RepeatSkipReason => {
  if (answer === undefined) {
    return 'SELECTION_NOT_EQUIVALENT';
  }
  return answer.status === 'NOT_EQUIVALENT' ? answer.reason : 'CURRENT_RULE_UNAVAILABLE';
};

/** A source line the owner of the history already judged non-repeatable is a skip and is never offered to Catalog. */
export const sourceLineResult = (line: RepeatHistoricalLine): RepeatLineResult | undefined =>
  line.status === 'REPEATABLE'
    ? undefined
    : { outcome: 'SKIPPED', reason: repeatSkipReasonOf(line.reason), sourceLineRef: line.sourceLineRef };

export type LineResolution =
  | { readonly kind: 'FIXED'; readonly result: RepeatLineResult }
  | {
      readonly kind: 'OCCURRENCE';
      readonly line: RepeatableLine;
      readonly occurrence: ProjectedOccurrence;
      readonly resultingAmount: string;
    };

/** One line resolved for today with the identity the occurrence will have, or the one reason it is skipped. */
export const resolveRepeatLine = Effect.fn('cartRepeatResolution.resolve')(function* resolveLine(input: {
  readonly historical: HistoricalSelectionPort;
  readonly line: RepeatHistoricalLine;
  readonly occurrenceId: string;
  readonly owners: Pick<CartOwnerPortSet, 'catalog'>;
  readonly sourceOrderRef: RepeatPurchaseIntent['sourceOrderRef'];
  readonly tenantId: string;
}) {
  const { line } = input;
  const fixed = sourceLineResult(line);
  if (fixed !== undefined || line.status !== 'REPEATABLE') {
    return {
      kind: 'FIXED',
      result: fixed ?? { outcome: 'SKIPPED', reason: 'SOURCE_NOT_REPEATABLE', sourceLineRef: line.sourceLineRef },
    } satisfies LineResolution;
  }
  const skipped = (reason: RepeatSkipReason) =>
    ({
      kind: 'FIXED',
      result: { outcome: 'SKIPPED', reason, sourceLineRef: line.sourceLineRef },
    }) satisfies LineResolution;
  const answer = yield* input.historical.resolve({
    line,
    sourceOrderRef: input.sourceOrderRef,
    tenantId: input.tenantId,
  });
  const unit = decodeUnit(line.requestedQuantity.unitRef);
  if (answer.status !== 'EQUIVALENT' || Option.isNone(unit)) {
    return skipped(skipReasonOfAnswer(answer.status === 'EQUIVALENT' ? undefined : answer));
  }
  const occurrence: ProjectedOccurrence = {
    material: true,
    occurrenceId: input.occurrenceId,
    requested: { amount: line.requestedQuantity.amount, unitRef: unit.value },
    selection: answer.selection,
  };
  const prepared = assessCatalogPreparation(
    occurrence,
    yield* input.owners.catalog.prepare({ amount: line.requestedQuantity.amount, selection: answer.selection }),
    input.tenantId,
  );
  if (prepared.kind === 'VERDICT') {
    return skipped(skipReasonOfVerdict(prepared.verdict));
  }
  return {
    kind: 'OCCURRENCE',
    line,
    occurrence,
    resultingAmount: prepared.preparation.resultingAmount,
  } satisfies LineResolution;
});

/** What the Cart tells the edge of one resolved line: the exact native selection and both quantities, or the skip. */
export const resolvedLineOf = (resolution: LineResolution): RepeatResolvedLine => {
  if (resolution.kind === 'FIXED') {
    return resolution.result.outcome === 'SKIPPED'
      ? { reason: resolution.result.reason, sourceLineRef: resolution.result.sourceLineRef, status: 'SKIPPED' }
      : { reason: 'SOURCE_NOT_REPEATABLE', sourceLineRef: resolution.result.sourceLineRef, status: 'SKIPPED' };
  }
  const { line, occurrence } = resolution;
  return {
    changed: !amountIsSame(resolution.resultingAmount, line.requestedQuantity.amount),
    occurrenceId: occurrence.occurrenceId,
    requestedQuantity: line.requestedQuantity,
    resultingQuantity: { amount: resolution.resultingAmount, unitRef: line.requestedQuantity.unitRef },
    selection: occurrence.selection,
    sourceLineRef: line.sourceLineRef,
    status: 'READY',
  };
};

/**
 * The exact candidate of one repeat: its canonical material, its digest and the identity each source line's occurrence
 * has. The edge, the verification Read and the Action compute the same, so a receipt sealed by one is read by the others.
 */
export const repeatCandidateOf = Effect.fn('cartRepeatResolution.candidate')(function* candidateOfRepeat(input: {
  readonly intent: RepeatPurchaseIntent;
  readonly scope: CartScope;
}) {
  const { intent } = input;
  const linesDigest = yield* repeatLinesDigestOf(intent.lines);
  const base = {
    linesDigest,
    repeatPurchaseIntentId: intent.repeatPurchaseIntentId,
    scope: input.scope,
    sourceOrderRef: intent.sourceOrderRef,
    version: 'cart-repeat-candidate.v2',
  } as const;
  const material = intent.replaceOpenCart === undefined ? base : { ...base, replaceOpenCart: intent.replaceOpenCart };
  const { candidateMaterial, digest } = yield* Effect.all(
    { candidateMaterial: encodeCartRepeatCandidateMaterial(material), digest: cartRepeatCandidateDigestOf(material) },
    { concurrency: 2 },
  );
  const ids = yield* newOccurrenceIdsOf(digest, intent.lines.length);
  return { candidateMaterial, digest, ids };
});
