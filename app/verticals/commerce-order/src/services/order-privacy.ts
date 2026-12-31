import type { ScopedTransactionExecutor } from '@app/core-runtime';
import { trustedNow } from '@app/core-runtime';
import type {
  PrivacyMeasure,
  PrivacyOwnerCoveragePart,
  PrivacyOwnerCoverageResult,
  PrivacyOwnerExecutionOutcome,
  PrivacyOwnerScope,
} from '@app/shared-contracts';
import { and, eq, isNotNull, or } from 'drizzle-orm';
import type { DateTime } from 'effect';
import { Effect } from 'effect';
import {
  commitmentHistory,
  committedOrders,
  finalizationIntents,
  orderCancellations,
  orderInvoices,
  orderSubmissions,
} from '../db/schema.ts';
import { acceptedRows, acceptedOrderOf } from './accepted-order-read.ts';

/** Physical copies, including indirect identifiers. Retention periods, applicable holds and
 * disclosure grants require separate decisions. A restricted projection leaves its source intact. */
export const orderCopyInventory = {
  attempt:
    'Order commitment_attempts. Buyer principal, submission or correlation, Bundle hash, revision and Order linkage.',
  bundle:
    'Order acceptance_bundles.snapshot and buyer principal. Frozen attribution, invoice recipient, delivery, purpose-bound contacts and privacy references, items, terms, pricing and candidate evidence share one hashed purchase.',
  commit:
    'Order committed_orders.snapshot and number. Direct binding, recording principal, authority, payment authorization and proof references. Approved B2B also retains approval and commitment evidence.',
  events:
    'Core event, audit and outbox storage retains operation and acceptance references. Delivery and recipient copies require separate verification.',
  history: 'Order commitment_history. Operation, revision, time and proof references for the retained decision trail.',
  index:
    'Core search_structured_entries, codes, occurrences, text derivatives and staff versions. Number, ID, storefront, status and optional buyer Party relation. Party Registry controls related names. Historical epochs require separate verification.',
  proofs:
    'Order finalization_intents.result. Stored preparation or proof response, including prior revisions, pricing, payment, promotion, inventory and assortment evidence.',
  requests:
    'Order finalization_intents.data and keys. Direct binding and revision. Approved preparation can retain buyer work, input and candidate evidence before an attempt exists.',
  responses:
    'Core action_invocations.committed_reply_json and actor metadata. Direct preparation status, proof references and receipt with number and OrderRef. Approved v1 replies can include full state, proposal, parties, addresses, proofs and history. Replay denial does not delete them.',
  retained:
    'Order consumption intent and completion time, imported ERP invoice references and amounts, cancellation principal, reason and line quantities. Each has a separate lifecycle.',
  sources:
    'Party, customer, pricing, payment, delivery and other issuers retain their own source evidence. Profile changes do not replace accepted facts.',
  submission:
    'Order order_submissions. The Cart and review references, original commitment time, continuity reference and confirmed terms remain linked to the accepted purchase.',
} as const;

const inspectCopies = Effect.fn('Order.inspectCopies')(function* inspectCopies(
  tx: ScopedTransactionExecutor,
  orderId: string,
  tenantId: string,
  legalEntityId: string,
) {
  const [row] = yield* acceptedRows(tx).where(
    and(
      eq(committedOrders.tenantId, tenantId),
      eq(committedOrders.legalEntityId, legalEntityId),
      eq(committedOrders.orderId, orderId),
    ),
  );
  if (row === undefined) {
    return null;
  }
  yield* acceptedOrderOf(row);
  // The v1 preparation starts before its Attempt exists. Its immutable attempt_id stays null.
  const preparation =
    row.submissionId === null && row.buyerPrincipalId !== null
      ? and(
          eq(finalizationIntents.stage, 'PREPARE'),
          eq(finalizationIntents.buyerPrincipalId, row.buyerPrincipalId),
          eq(finalizationIntents.businessKey, row.commitmentCorrelationId),
        )
      : undefined;
  const [intents, history, invoices, cancellations, submissions] = yield* Effect.all(
    [
      tx
        .select({ hasResult: isNotNull(finalizationIntents.result).mapWith(Boolean), id: finalizationIntents.intentId })
        .from(finalizationIntents)
        .where(
          and(
            eq(finalizationIntents.tenantId, tenantId),
            eq(finalizationIntents.legalEntityId, legalEntityId),
            or(eq(finalizationIntents.attemptId, row.attemptId), preparation),
          ),
        )
        .orderBy(finalizationIntents.intentId),
      tx
        .select({ revision: commitmentHistory.revision })
        .from(commitmentHistory)
        .where(
          and(
            eq(commitmentHistory.tenantId, tenantId),
            eq(commitmentHistory.legalEntityId, legalEntityId),
            eq(commitmentHistory.attemptId, row.attemptId),
          ),
        )
        .orderBy(commitmentHistory.revision),
      tx
        .select({ key: orderInvoices.invoiceNumber })
        .from(orderInvoices)
        .where(
          and(
            eq(orderInvoices.tenantId, tenantId),
            eq(orderInvoices.legalEntityId, legalEntityId),
            eq(orderInvoices.orderNumber, row.orderNumber),
          ),
        )
        .orderBy(orderInvoices.invoiceNumber),
      tx
        .select({ key: orderCancellations.invocationId })
        .from(orderCancellations)
        .where(
          and(
            eq(orderCancellations.tenantId, tenantId),
            eq(orderCancellations.legalEntityId, legalEntityId),
            eq(orderCancellations.orderId, orderId),
          ),
        )
        .orderBy(orderCancellations.invocationId),
      row.submissionId === null
        ? Effect.succeed([])
        : tx
            .select({ reference: orderSubmissions.reference })
            .from(orderSubmissions)
            .where(
              and(
                eq(orderSubmissions.tenantId, tenantId),
                eq(orderSubmissions.legalEntityId, legalEntityId),
                eq(orderSubmissions.submissionId, row.submissionId),
              ),
            )
            .orderBy(orderSubmissions.reference),
    ],
    { concurrency: 1 },
  );
  return new Map([
    [
      'retained',
      [
        ...invoices.map(({ key }) => `invoices:${row.orderNumber}:${key}`),
        ...cancellations.map(({ key }) => `cancellations:${key}`),
        ...(row.consumptionIntent === null ? [] : [`consumption:${row.consumptionIntent}`]),
      ],
    ],
    ['submission', submissions.map(({ reference }) => `submission:${reference}`)],
    ['bundle', [row.bundleId]],
    ['commit', [orderId]],
    ['attempt', [row.attemptId]],
    ['history', history.map(({ revision }) => `history:${row.attemptId}:${revision}`)],
    ['requests', intents.map(({ id }) => `data:${id}`)],
    ['proofs', intents.flatMap(({ hasResult, id }) => (hasResult ? [`result:${id}`] : []))],
  ]);
});

/** Internal adapter for an already authorized, single accepted Order. Lookup references
 * never establish subject identity or access. No subject-wide discovery or disposal is supported. */
export const orderPrivacyCoverage = Effect.fn('Order.privacyCoverage')(function* orderPrivacyCoverage(
  tx: ScopedTransactionExecutor,
  scope: PrivacyOwnerScope,
) {
  const { legalEntityId, tenantId } = tx.scope;
  const [orderId] = scope.trustedLookupRefs;
  const copies =
    legalEntityId !== undefined &&
    scope.tenantId === tenantId &&
    scope.controllerRef === legalEntityId &&
    scope.requestedScopeRef === orderId &&
    scope.ownerCapability === 'commerce.order' &&
    scope.trustedLookupRefs.length === 1 &&
    orderId !== undefined
      ? yield* inspectCopies(tx, orderId, tenantId, legalEntityId)
      : undefined;
  const assessedAt = yield* trustedNow;
  const coverageParts = scope.requestedScopePartRefs.map((scopeRef): PrivacyOwnerCoveragePart => {
    const foundContentRefs = copies?.get(scopeRef) ?? [];
    const part = { evidenceRefs: foundContentRefs, foundContentRefs, observedAt: assessedAt, scopeRef };
    if (foundContentRefs.length > 0 || (scopeRef === 'retained' && copies?.has(scopeRef) === true)) {
      return { ...part, coverageStatus: 'COMPLETE' };
    }
    return {
      ...part,
      coverageStatus: 'INDETERMINATE',
      unresolvedReason:
        copies?.has(scopeRef) === true ? 'required-order-evidence-unverified' : 'outside-verified-order-scope',
    };
  });
  const found = coverageParts.some((part) => part.foundContentRefs.length > 0);
  const complete = coverageParts.every((part) => part.coverageStatus === 'COMPLETE');
  const absent = complete ? 'NO_DATA' : 'UNKNOWN';
  const incomplete = found ? 'PARTIAL' : 'INDETERMINATE';
  return {
    assessedAt,
    contentStatus: found ? 'FOUND' : absent,
    coverageParts,
    coverageStatus: complete ? 'COMPLETE' : incomplete,
    evidenceRefs: coverageParts.flatMap((part) => part.evidenceRefs),
    scope,
  } satisfies PrivacyOwnerCoverageResult;
});

export const blockedOrderDeletion = (
  measure: PrivacyMeasure,
  confirmedAt: DateTime.Utc,
  outcomeRef: string,
): PrivacyOwnerExecutionOutcome | undefined =>
  measure.scope.ownerCapability === 'commerce.order' && measure.intendedOutcome === 'DELETE'
    ? {
        affectedContentRefs: [],
        confirmedAt,
        evidenceRefs: [],
        measureRef: measure.measureRef,
        outcomeRef,
        reason:
          'Order has no supported removal for retained records or separable content. Replay and index rebuild suppression are unverified.',
        reconciliationRequired: true,
        remainingContentRefs: measure.targetContentRefs,
        scope: measure.scope,
        sourceDecisionRef: measure.sourceDecisionRef,
        sourceDecisionRevision: measure.sourceDecisionRevision,
        status: 'BLOCKED',
      }
    : undefined;
