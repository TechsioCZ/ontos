import { DateTime, Effect, Schema, Struct } from 'effect';
import { expect, it } from 'effect-rstest';
import { DirectBundleSchema, verifyDirectPurchase } from '../../shared/domain/direct-order.ts';
import type { CommitDirect, DirectBinding, DirectBundle } from '../../shared/domain/direct-order.ts';
import { directBundleHash } from '../../src/services/direct-order-persistence.ts';
import { withTaxPurchaser } from '../support/accepted-commercial.ts';
import { OrderAcceptanceBundleSchema } from '../../shared/domain/order-commitment.ts';
import { computeOrderBundleHash } from '../../src/services/order-commitment-persistence.ts';
import { acceptedOrderExport } from '../../src/services/accepted-order-export.ts';
import { orderStaffIndexEntry } from '../../src/services/order-staff-index.service.ts';
import { staffRow } from '../../src/services/order-staff-records.ts';
import { directOrderInput, storedDirectEvidence } from '../support/direct-order.ts';
import {
  storedApprovalEvidence,
  gatewayConfirmation,
  gatewayLegalEntityId,
  gatewayQuotation,
  gatewayTenantId,
  makeGatewayConsumptionState,
} from '../support/order-approval-gateway-state.ts';
import { verifiedScope } from '../support/verified-gateway-scope.ts';

const orderId = 'order:opaque';
const orderNumber = '0000000041';
const legalEntityId = gatewayLegalEntityId;
const tenantId = gatewayTenantId;
const orderRef = { moduleId: 'commerce.order', resourceId: orderId, resourceType: 'commerce.order.order', tenantId };

const directRow = Effect.fn('AcceptedOrderReadTest.directRow')(function* directRow(
  bundle: DirectBundle,
  binding: DirectBinding,
  commit: CommitDirect,
) {
  const acceptedAt = bundle.orderCommitmentTime;
  const committedAt = DateTime.add(DateTime.makeUnsafe(acceptedAt), { seconds: 7 });
  return {
    ...binding,
    approvalRequestId: null,
    bundle: yield* Schema.encodeEffect(Schema.toCodecJson(DirectBundleSchema))(bundle),
    bundleApprovalRequestId: null,
    buyerPrincipalId: null,
    commitmentCorrelationId: binding.submissionId,
    committedAt: DateTime.toDateUtc(committedAt),
    completedAt: null,
    consumptionIntent: null,
    orderId,
    orderNumber,
    snapshot: {
      ...storedDirectEvidence(commit, binding.bundleHash),
      acceptedAt,
      binding,
      committedAt: DateTime.formatIso(committedAt),
      orderNumber,
      orderRef,
      version: 'accepted-order.v2',
    },
  };
});

it.effect('reads a Guest by its persisted number and rejects detached or tampered snapshots', () =>
  Effect.gen(function* guest() {
    const { commit, prepare } = yield* directOrderInput(verifiedScope({ legalEntityId, tenantId }));
    const { binding, bundle } = prepare;
    const row = yield* directRow(bundle, binding, commit);
    const staff = yield* staffRow(row);
    expect(yield* Effect.isFailure(acceptedOrderExport(row))).toBe(true);
    expect(staff.record).toMatchObject({ number: orderNumber, orderRef, status: 'COMMITTED' });
    expect(staff.record).not.toHaveProperty('counterpartyRef');
    const entry = orderStaffIndexEntry(staff);
    expect(entry.fields.orderId.map((code) => code.value)).toEqual([orderNumber, orderId]);
    expect(entry.related?.buyer).toBeUndefined();
    for (const change of [
      { snapshot: Struct.omit(row.snapshot, ['authority']) },
      { snapshot: Struct.omit(row.snapshot, ['paymentAuthorizationId']) },
      { snapshot: { ...row.snapshot, authority: { ...row.snapshot.authority, decision: 'REVOKED' } } },
      { snapshot: { ...row.snapshot, version: 'accepted-order.v3' } },
      { orderId: 'other' },
      { legalEntityId: 'other' },
      { orderNumber: '0000000042' },
      { bundleHash: 'f'.repeat(64) },
      { submissionId: 'other' },
      { buyerPrincipalId: 'other' },
      { consumptionIntent: 'wrong' },
      {
        bundle: yield* Schema.encodeEffect(Schema.toCodecJson(DirectBundleSchema))({
          ...bundle,
          candidateHash: 'b'.repeat(64),
        }),
      },
    ]) {
      expect(yield* Effect.isFailure(staffRow({ ...row, ...change }))).toBe(true);
    }
  }),
);

// #2394: an Order accepted before a Guest's TAX named the Guest's own purchase stays readable, with its original
// amounts and number, while a new admission of the same Bundle is refused.
it.effect('keeps reading a Guest Order retained from before #2394 that a new admission refuses', () =>
  Effect.gen(function* retainedGuest() {
    const { commit, prepare } = yield* directOrderInput(verifiedScope({ legalEntityId, tenantId }));
    const { partyId } = prepare.bundle.purchase.buyer;
    const commercial = withTaxPurchaser(prepare.bundle.commercial, {
      _tag: 'RETAIL_CUSTOMER',
      purchasingSubjectRef: partyId,
    });
    const bundle = { ...prepare.bundle, commercial };
    const binding = { ...prepare.binding, bundleHash: yield* directBundleHash(bundle) };
    expect(yield* verifyDirectPurchase(prepare.bundle, prepare.binding, 'NEW')).toBe(true);
    expect(yield* verifyDirectPurchase(bundle, binding, 'NEW')).toBe(false);
    expect(yield* verifyDirectPurchase(bundle, binding, 'RETAINED')).toBe(true);
    const row = yield* directRow(bundle, binding, commit);
    const staff = yield* staffRow(row);
    expect(staff.record).toMatchObject({ number: orderNumber, orderRef, status: 'COMMITTED' });
    const other = withTaxPurchaser(prepare.bundle.commercial, {
      _tag: 'RETAIL_CUSTOMER',
      purchasingSubjectRef: 'party-of-someone-else',
    });
    const foreign = { ...prepare.bundle, commercial: other };
    const foreignBinding = { ...prepare.binding, bundleHash: yield* directBundleHash(foreign) };
    expect(yield* Effect.isFailure(staffRow(yield* directRow(foreign, foreignBinding, commit)))).toBe(true);
  }),
);

it.effect('reads a v1 proposal and keeps its approval state separate from the assigned number', () =>
  Effect.gen(function* legacy() {
    const { attempt, bundle: source } = makeGatewayConsumptionState(gatewayQuotation, gatewayConfirmation);
    const bundle = { ...source, bundleHash: yield* computeOrderBundleHash(source) };
    const acceptedAt = DateTime.formatIso(bundle.orderCommitmentTime);
    const binding = { ...attempt.binding, bundleHash: bundle.bundleHash };
    const row = {
      approvalRequestId: bundle.approvalRequestRef.resourceId,
      attemptId: attempt.binding.attemptRef.resourceId,
      bundle: yield* Schema.encodeEffect(Schema.toCodecJson(OrderAcceptanceBundleSchema))(bundle),
      bundleApprovalRequestId: bundle.approvalRequestRef.resourceId,
      bundleHash: bundle.bundleHash,
      bundleId: bundle.bundleRef.resourceId,
      buyerPrincipalId: bundle.buyerPrincipalId,
      commitmentCorrelationId: attempt.commitmentCorrelationId,
      committedAt: DateTime.toDateUtc(bundle.orderCommitmentTime),
      completedAt: DateTime.toDateUtc(bundle.orderCommitmentTime),
      consumptionIntent: 'intent-1',
      legalEntityId,
      orderId,
      orderNumber,
      snapshot: {
        acceptedAt,
        approvalRequestRef: bundle.approvalRequestRef,
        binding,
        ...storedApprovalEvidence(
          bundle.buyerPrincipalId,
          attempt.commitmentCorrelationId,
          bundle.approvalRequestRef,
          binding,
        ),
        committedAt: acceptedAt,
        consumptionIntent: 'intent-1',
        orderRef,
      },
      submissionId: null,
      tenantId,
    };
    const staff = yield* staffRow(row);
    const exported = yield* acceptedOrderExport(row);
    for (const change of [
      { bundleHash: 'f'.repeat(64) },
      { orderId: 'other' },
      { attemptId: 'other' },
      { legalEntityId: 'other' },
      { buyerPrincipalId: 'other' },
      { approvalRequestId: 'other' },
      { commitmentCorrelationId: 'other' },
      { snapshot: Struct.omit(row.snapshot, ['approvalProof']) },
      { snapshot: Struct.omit(row.snapshot, ['pricingProof']) },
      { snapshot: { ...row.snapshot, commitmentCorrelationId: 'other' } },
      { consumptionIntent: null },
      { consumptionIntent: 'wrong' },
      { snapshot: { acceptedAt, approvalRequestRef: bundle.approvalRequestRef, committedAt: acceptedAt, orderRef } },
      { snapshot: { ...row.snapshot, acceptedAt: '2020-01-01T00:00:00.000Z' } },
    ]) {
      expect(yield* Effect.isFailure(staffRow({ ...row, ...change }))).toBe(true);
      expect(yield* Effect.isFailure(acceptedOrderExport({ ...row, ...change }))).toBe(true);
    }
    expect(staff.record).toMatchObject({
      number: orderNumber,
      orderRef,
      status: 'COMPLETED',
      totals: { total: bundle.proposal.totals.total },
    });
    expect(exported).toMatchObject({ orderNumber, orderRef, totals: bundle.proposal.totals });
    expect(staff.record.lines[0].lineId).toBe(exported.lines[0]?.lineId);
  }),
);
