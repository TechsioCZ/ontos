import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { CoreSearchResourceRefSchema } from '@app/core-runtime';
import { PurchaseProposalRevisionSchema } from '@app/commerce-customer-context/api/order-commitment-approval-evidence';
import { and, asc, count, eq, gt, gte } from 'drizzle-orm';
import { DateTime, Effect, Option, Schema } from 'effect';

import { AcceptedOrdersResponseSchema } from '../../shared/apis/accepted-orders.ts';
import type { AcceptedOrdersRequest } from '../../shared/apis/accepted-orders.ts';
import { acceptanceBundles, commitmentAttempts, committedOrders } from '../db/schema.ts';

export class AcceptedOrderExportUnavailable extends Schema.TaggedError<AcceptedOrderExportUnavailable>()(
  'AcceptedOrderExportUnavailable',
  { reason: Schema.String },
) {}

const unavailable = (cause?: unknown) => {
  const failure = new AcceptedOrderExportUnavailable({ reason: 'Accepted Orders are unavailable' });
  return cause === undefined ? failure : Object.defineProperty(failure, 'cause', { value: cause });
};

const proposal = PurchaseProposalRevisionSchema.fields;
const BuyerPrincipalIdSchema = Schema.String.pipe(Schema.brand('BuyerPrincipalId'), Schema.decodeTo(Schema.String));
const OccurrenceIdSchema = Schema.String.pipe(Schema.brand('OccurrenceId'), Schema.decodeTo(Schema.String));
const StorefrontIdSchema = Schema.String.pipe(Schema.brand('StorefrontId'), Schema.decodeTo(Schema.String));

/** Only what the export states, so that it does not depend on the rest of the retained Bundle. */
const RetainedBundleSchema = Schema.Struct({
  buyerPrincipalId: BuyerPrincipalIdSchema,
  finalization: Schema.Struct({
    tax: Schema.Struct({
      result: Schema.Struct({
        handoff: Schema.optionalKey(
          Schema.Struct({
            outcome: Schema.Struct({
              decision: Schema.Struct({
                units: Schema.Array(
                  Schema.Struct({
                    taxableSupplyUnit: Schema.Struct({ mapping: Schema.Struct({ occurrenceId: OccurrenceIdSchema }) }),
                    treatment: Schema.Struct({ ratePercent: Schema.optionalKey(Schema.String) }),
                  }),
                ),
              }),
            }),
          }),
        ),
      }),
    }),
  }),
  proposal: Schema.Struct({
    currency: proposal.currency,
    deliveryDestination: proposal.deliveryDestination,
    identity: proposal.identity,
    invoiceRecipient: proposal.invoiceRecipient,
    lines: proposal.lines,
    orderInstructions: proposal.orderInstructions,
    payment: proposal.payment,
    paymentTerm: proposal.paymentTerm,
    totals: proposal.totals,
  }),
  storefrontId: StorefrontIdSchema,
});
type RetainedBundle = typeof RetainedBundleSchema.Type;

/** A proposal line's configuration is its exact Catalog selection. */
const SelectedVariantSchema = Schema.Struct({ variantRef: CoreSearchResourceRefSchema });
const decodeVariant = Schema.decodeUnknownOption(SelectedVariantSchema);

/**
 * The rate the accepted Tax decision applied to this line's occurrence. A line the decision does not map, or maps to
 * differing rates, has none.
 */
const vatRatesByLine = (bundle: RetainedBundle): ReadonlyMap<string, string> => {
  const rates = new Map<string, Set<string>>();
  for (const unit of bundle.finalization.tax.result.handoff?.outcome.decision.units ?? []) {
    const { occurrenceId } = unit.taxableSupplyUnit.mapping;
    const { ratePercent } = unit.treatment;
    if (ratePercent !== undefined) {
      rates.set(occurrenceId, (rates.get(occurrenceId) ?? new Set()).add(ratePercent));
    }
  }
  return new Map(
    [...rates].flatMap(([lineId, values]) => (values.size === 1 ? [...values].map((value) => [lineId, value]) : [])),
  );
};

const orderView = (
  row: {
    readonly committedAt: Date;
    readonly orderId: string;
    readonly orderNumber: string;
    readonly tenantId: string;
  },
  acceptedAt: string,
  bundle: RetainedBundle,
) => {
  const rates = vatRatesByLine(bundle);
  const { identity, orderInstructions } = bundle.proposal;
  const order = {
    acceptedAt: DateTime.makeUnsafe(acceptedAt),
    buyer: {
      buyerPrincipalId: bundle.buyerPrincipalId,
      counterpartyRef: identity.counterpartyRef,
      profileRef: identity.profileRef,
    },
    committedAt: DateTime.makeUnsafe(row.committedAt),
    currency: bundle.proposal.currency,
    deliveryDestination: bundle.proposal.deliveryDestination,
    invoiceRecipient: bundle.proposal.invoiceRecipient,
    lines: bundle.proposal.lines.map((line) => {
      const variant = decodeVariant(line.configuration);
      const rate = rates.get(line.lineId);
      const view = {
        discount: line.discount,
        fees: line.fees,
        lineId: line.lineId,
        lineTotal: line.lineTotal,
        productRef: line.productRef,
        quantity: line.quantity,
        tax: line.tax,
        unitPrice: line.unitPrice,
      };
      const rated = rate === undefined ? view : { ...view, vatRatePercent: rate };
      return Option.isSome(variant) ? { ...rated, variantRef: variant.value.variantRef } : rated;
    }),
    orderNumber: row.orderNumber,
    orderRef: {
      moduleId: 'commerce.order',
      resourceId: row.orderId,
      resourceType: 'commerce.order.order',
      tenantId: row.tenantId,
    },
    payment: bundle.proposal.payment,
    paymentTermCode: bundle.proposal.paymentTerm.code,
    storefrontId: bundle.storefrontId,
    totals: bundle.proposal.totals,
  };
  return orderInstructions === undefined ? order : { ...order, orderInstructions };
};

/** One page of the selling Legal Entity's committed Orders, by order number, from Order's own records only. */
export const readAcceptedOrders = Effect.fn('AcceptedOrders.read')(function* readAcceptedOrders(
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
  request: AcceptedOrdersRequest,
) {
  const { legalEntityId, tenantId } = scope;
  if (
    legalEntityId === undefined ||
    transaction.scope.tenantId !== tenantId ||
    transaction.scope.legalEntityId !== legalEntityId
  ) {
    return yield* unavailable();
  }
  const selected = and(
    eq(committedOrders.tenantId, tenantId),
    eq(committedOrders.legalEntityId, legalEntityId),
    request.committedFrom === undefined
      ? undefined
      : gte(committedOrders.committedAt, DateTime.toDateUtc(request.committedFrom)),
    request.afterOrderNumber === undefined ? undefined : gt(committedOrders.orderNumber, request.afterOrderNumber),
  );
  const [[total], rows] = yield* Effect.all(
    [
      transaction.select({ value: count() }).from(committedOrders).where(selected).pipe(Effect.mapError(unavailable)),
      transaction
        .select({
          bundle: acceptanceBundles.snapshot,
          committedAt: committedOrders.committedAt,
          orderId: committedOrders.orderId,
          orderNumber: committedOrders.orderNumber,
          snapshot: committedOrders.snapshot,
        })
        .from(committedOrders)
        .innerJoin(
          commitmentAttempts,
          and(
            eq(commitmentAttempts.tenantId, committedOrders.tenantId),
            eq(commitmentAttempts.legalEntityId, committedOrders.legalEntityId),
            eq(commitmentAttempts.attemptId, committedOrders.attemptId),
          ),
        )
        .innerJoin(
          acceptanceBundles,
          and(
            eq(acceptanceBundles.tenantId, commitmentAttempts.tenantId),
            eq(acceptanceBundles.legalEntityId, commitmentAttempts.legalEntityId),
            eq(acceptanceBundles.bundleId, commitmentAttempts.bundleId),
          ),
        )
        .where(selected)
        .orderBy(asc(committedOrders.orderNumber))
        .limit(request.limit)
        .offset(request.offset)
        .pipe(Effect.mapError(unavailable)),
    ],
    // One transaction connection: the two reads run in turn.
    { concurrency: 1 },
  );
  const orders = yield* Effect.forEach(
    rows,
    (row) =>
      Schema.decodeUnknownEffect(RetainedBundleSchema)(row.bundle).pipe(
        Effect.map((bundle) => orderView({ ...row, tenantId }, row.snapshot.acceptedAt, bundle)),
        Effect.mapError(unavailable),
      ),
    { concurrency: 1 },
  );
  // A retained record the public response cannot state is unavailable, never silently thinned.
  return yield* Schema.decodeUnknownEffect(Schema.toType(AcceptedOrdersResponseSchema))({
    count: total?.value ?? 0,
    limit: request.limit,
    offset: request.offset,
    orders,
  }).pipe(Effect.mapError(unavailable));
});
