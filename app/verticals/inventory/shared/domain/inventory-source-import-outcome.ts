import type { Effect as EffectType } from 'effect';
import { Option, Schema } from 'effect';

import {
  InventorySourceAssertionIdSchema,
  InventorySourceAssertionProposalSchema,
} from './inventory-source-assertion.ts';
import type { InventorySourceAssertionProposal } from './inventory-source-assertion.ts';
import {
  compareInventorySourceOrdering,
  inventorySourceAssertionsClaimSameIdentityOrRevision,
  inventorySourceAssertionsHaveSameMaterialContent,
  inventorySourceAssertionsShareStream,
} from './inventory-source-ordering.ts';
import { CurrentOnHandEvidenceSchema, StockQuantitySchema, UnknownOnHandEvidenceSchema } from './stock-position.ts';
import type { StockPositionOnHandEvidence } from './stock-position.ts';
import { InventorySourceConflictRefSchema } from '../resources/inventory-source-conflict.ts';

const reason = Schema.String.check(Schema.isTrimmed(), Schema.isMinLength(1), Schema.isMaxLength(300));
export const InventorySourceImportActionInvocationIdSchema = Schema.String.check(Schema.isUUID()).pipe(
  Schema.brand('ActionInvocationId'),
);
export type InventorySourceImportActionInvocationId = typeof InventorySourceImportActionInvocationIdSchema.Type;

export const AcceptedInventorySourceImportOutcomeSchema = Schema.Struct({
  assertionId: InventorySourceAssertionIdSchema,
  postEffectOnHand: StockQuantitySchema,
  status: Schema.Literal('ACCEPTED'),
});
export const DuplicateInventorySourceImportOutcomeSchema = Schema.Struct({
  assertionId: InventorySourceAssertionIdSchema,
  duplicateOfAssertionId: InventorySourceAssertionIdSchema,
  reason,
  status: Schema.Literal('DUPLICATE'),
});
export const StaleInventorySourceImportOutcomeSchema = Schema.Struct({
  assertionId: InventorySourceAssertionIdSchema,
  currentAssertionId: Schema.optionalKey(InventorySourceAssertionIdSchema),
  reason,
  status: Schema.Literal('STALE'),
});
export const RejectedInventorySourceImportOutcomeSchema = Schema.Struct({
  assertionId: InventorySourceAssertionIdSchema,
  reason,
  status: Schema.Literal('REJECTED'),
});
export const ReconciliationIndeterminateInventorySourceImportOutcomeSchema = Schema.Struct({
  assertionId: InventorySourceAssertionIdSchema,
  reason: reason.check(
    Schema.makeFilter((value) =>
      value === 'INVENTORY_SOURCE_CONFLICT'
        ? 'Inventory Source Conflict outcomes require exact conflict refs'
        : undefined,
    ),
  ),
  reconciliationRequired: Schema.Literal(true),
  status: Schema.Literal('INDETERMINATE'),
});
export const ConflictIndeterminateInventorySourceImportOutcomeSchema = Schema.Struct({
  assertionId: InventorySourceAssertionIdSchema,
  conflictRefs: Schema.Array(InventorySourceConflictRefSchema).check(Schema.isMinLength(1)),
  reason: Schema.Literal('INVENTORY_SOURCE_CONFLICT'),
  reconciliationRequired: Schema.Literal(true),
  status: Schema.Literal('INDETERMINATE'),
});
export const IndeterminateInventorySourceImportOutcomeSchema = Schema.Union([
  ReconciliationIndeterminateInventorySourceImportOutcomeSchema,
  ConflictIndeterminateInventorySourceImportOutcomeSchema,
]);

export const InventorySourceImportOutcomeSchema = Schema.Union([
  AcceptedInventorySourceImportOutcomeSchema,
  DuplicateInventorySourceImportOutcomeSchema,
  StaleInventorySourceImportOutcomeSchema,
  RejectedInventorySourceImportOutcomeSchema,
  IndeterminateInventorySourceImportOutcomeSchema,
]);
export type InventorySourceImportOutcome = typeof InventorySourceImportOutcomeSchema.Type;

export const InventorySourceImportLedgerEntrySchema = Schema.Struct({
  actionInvocationId: InventorySourceImportActionInvocationIdSchema,
  itemIndex: Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)),
  outcome: InventorySourceImportOutcomeSchema,
  proposal: InventorySourceAssertionProposalSchema,
});
export type InventorySourceImportLedgerEntry = typeof InventorySourceImportLedgerEntrySchema.Type;

export class InventorySourceImportUnavailable extends Schema.TaggedError<InventorySourceImportUnavailable>()(
  'InventorySourceImportUnavailable',
  {
    code: Schema.Literal('inventory_source_import_unavailable'),
    reason: Schema.Literal('Inventory Source Import persistence is temporarily unavailable'),
    retryable: Schema.Literal(true),
  },
) {}

export interface InventorySourceImportLedgerPersistence {
  readonly append: (
    entry: InventorySourceImportLedgerEntry,
    authorizationTarget?: InventorySourceAssertionProposal['positionRef'],
  ) => EffectType.Effect<InventorySourceImportLedgerEntry, InventorySourceImportUnavailable>;
  readonly findByInvocationItem: (
    actionInvocationId: InventorySourceImportActionInvocationId,
    itemIndex: number,
  ) => EffectType.Effect<Option.Option<InventorySourceImportLedgerEntry>, InventorySourceImportUnavailable>;
  /** Existing immutable evidence only; never an authoritative ordering head. Call after the Position lock. */
  readonly findPersistedSourceHistory: (
    proposal: InventorySourceAssertionProposal,
  ) => EffectType.Effect<readonly InventorySourceImportLedgerEntry[], InventorySourceImportUnavailable>;
  /**
   * The observations that say what the source last reported: the accepted ones, and the ones skipped as unchanged,
   * whose outcome says so.
   */
  readonly lockAndReadSettledHistory: (
    proposal: InventorySourceAssertionProposal,
  ) => EffectType.Effect<readonly InventorySourceImportLedgerEntry[], InventorySourceImportUnavailable>;
  /** The INDETERMINATE observations of the proposal's stream. Call after the Position lock. */
  readonly readUnresolvedHistory: (
    proposal: InventorySourceAssertionProposal,
  ) => EffectType.Effect<readonly InventorySourceImportLedgerEntry[], InventorySourceImportUnavailable>;
}

export const InventorySourceImportPreflightDecisionSchema = Schema.Union([
  Schema.Struct({ status: Schema.Literal('CANDIDATE') }),
  DuplicateInventorySourceImportOutcomeSchema,
  StaleInventorySourceImportOutcomeSchema,
  IndeterminateInventorySourceImportOutcomeSchema,
]);
export type InventorySourceImportPreflightDecision = typeof InventorySourceImportPreflightDecisionSchema.Type;

/** The `reason` of the DUPLICATE that answers a skipped item; `duplicateOfAssertionId` names the holding observation. */
export const UNCHANGED_QUANTITY_DUPLICATE_REASON = 'UNCHANGED_QUANTITY';

const isSettled = ({ outcome }: InventorySourceImportLedgerEntry): boolean =>
  outcome.status === 'ACCEPTED' ||
  (outcome.status === 'DUPLICATE' && outcome.reason === UNCHANGED_QUANTITY_DUPLICATE_REASON);

/**
 * Classifies against durable settled evidence: a later observation wins whether it was accepted or skipped as
 * unchanged. All other history is explanatory evidence only and never becomes the ordering head.
 */
export const classifyInventorySourceImport = (input: {
  readonly proposal: InventorySourceAssertionProposal;
  readonly settledHistory: readonly InventorySourceImportLedgerEntry[];
}): InventorySourceImportPreflightDecision => {
  const settled = input.settledHistory.filter(
    (entry) => isSettled(entry) && inventorySourceAssertionsShareStream(input.proposal, entry.proposal),
  );
  const claimants = settled.filter((entry) =>
    inventorySourceAssertionsClaimSameIdentityOrRevision(input.proposal, entry.proposal),
  );
  for (const entry of claimants) {
    const sameContent = inventorySourceAssertionsHaveSameMaterialContent(input.proposal, entry.proposal);
    // A skipped observation sent again is compared with the Position again, which may hold another figure by now.
    if (sameContent && entry.outcome.status !== 'ACCEPTED') {
      continue;
    }
    return sameContent
      ? {
          assertionId: input.proposal.assertionId,
          duplicateOfAssertionId: entry.proposal.assertionId,
          reason: 'The same source identity or revision with identical material content was already accepted',
          status: 'DUPLICATE',
        }
      : {
          assertionId: input.proposal.assertionId,
          reason: 'The same source identity or revision carries different material business content',
          reconciliationRequired: true,
          status: 'INDETERMINATE',
        };
  }
  for (const entry of settled) {
    const relation = compareInventorySourceOrdering(input.proposal.orderingEvidence, entry.proposal.orderingEvidence);
    if (relation === 'INCOMPARABLE') {
      return {
        assertionId: input.proposal.assertionId,
        reason: 'Owner evidence cannot establish an order relative to accepted source evidence',
        reconciliationRequired: true,
        status: 'INDETERMINATE',
      };
    }
    if (relation === 'OLDER') {
      return {
        assertionId: input.proposal.assertionId,
        // A skipped observation stands on the accepted one that already held its quantity.
        currentAssertionId:
          entry.outcome.status === 'DUPLICATE' ? entry.outcome.duplicateOfAssertionId : entry.proposal.assertionId,
        reason: 'Owner ordering evidence proves that a newer source assertion is already accepted',
        status: 'STALE',
      };
    }
  }
  return { status: 'CANDIDATE' };
};

/**
 * The position still holds the observation: its on-hand is that very evidence, or nothing was ever stated on it, so
 * the observation is the only figure there is. Anything else on hand is for the source to overwrite.
 */
export const positionHolds = (
  onHand: StockPositionOnHandEvidence,
  observation: InventorySourceAssertionProposal,
): boolean =>
  Schema.is(UnknownOnHandEvidenceSchema)(onHand) ||
  (Schema.is(CurrentOnHandEvidenceSchema)(onHand) &&
    onHand.evidenceRef === observation.ownerEvidenceRef &&
    onHand.quantity.amount === observation.quantity.amount);

/**
 * The newest accepted observation of the stream holds the proposal's quantity and the position still holds that
 * observation, unless a later observation of the same stream is still unresolved: then the source last said something
 * else, or nothing settles what it said.
 */
export const classifyUnchangedInventorySourceQuantity = (input: {
  readonly acceptedHistory: readonly InventorySourceImportLedgerEntry[];
  readonly onHand: Option.Option<StockPositionOnHandEvidence>;
  readonly proposal: InventorySourceAssertionProposal;
  readonly unresolvedHistory: readonly InventorySourceImportLedgerEntry[];
}): Option.Option<InventorySourceImportOutcome> => {
  const { proposal } = input;
  const inStream = (entry: InventorySourceImportLedgerEntry) =>
    inventorySourceAssertionsShareStream(proposal, entry.proposal);
  let newest: InventorySourceImportLedgerEntry | undefined;
  for (const entry of input.acceptedHistory) {
    if (
      entry.outcome.status === 'ACCEPTED' &&
      inStream(entry) &&
      (newest === undefined ||
        compareInventorySourceOrdering(entry.proposal.orderingEvidence, newest.proposal.orderingEvidence) === 'NEWER')
    ) {
      newest = entry;
    }
  }
  if (newest === undefined) {
    return Option.none();
  }
  const held = newest.proposal.quantity;
  const { amount, unitRef } = proposal.quantity;
  const unchanged =
    held.amount === amount &&
    held.unitRef.moduleId === unitRef.moduleId &&
    held.unitRef.resourceId === unitRef.resourceId &&
    held.unitRef.resourceType === unitRef.resourceType &&
    held.unitRef.tenantId === unitRef.tenantId;
  const superseded = input.unresolvedHistory.some(
    (entry) =>
      inStream(entry) &&
      compareInventorySourceOrdering(entry.proposal.orderingEvidence, newest.proposal.orderingEvidence) !== 'OLDER',
  );
  return unchanged && !superseded && Option.exists(input.onHand, (onHand) => positionHolds(onHand, newest.proposal))
    ? Option.some({
        assertionId: proposal.assertionId,
        duplicateOfAssertionId: newest.proposal.assertionId,
        reason: UNCHANGED_QUANTITY_DUPLICATE_REASON,
        status: 'DUPLICATE',
      })
    : Option.none();
};
