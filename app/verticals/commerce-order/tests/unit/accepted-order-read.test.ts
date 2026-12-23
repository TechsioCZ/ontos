import { DateTime, Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { DirectBundleSchema } from '../../shared/domain/direct-order.ts';
import { OrderAcceptanceBundleSchema } from '../../shared/domain/order-commitment.ts';
import { computeOrderBundleHash } from '../../src/services/order-commitment-persistence.ts';
import { acceptedOrderExport } from '../../src/services/accepted-order-export.ts';
import { orderStaffIndexEntry } from '../../src/services/order-staff-index.service.ts';
import { staffRow } from '../../src/services/order-staff-records.ts';
import { directOrderInput } from '../support/direct-order.ts';
import {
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

it.effect('reads a Guest by its persisted number and rejects detached or tampered snapshots', () =>
  Effect.gen(function* guest() {
    const { prepare } = yield* directOrderInput(verifiedScope({ legalEntityId, tenantId }));
    const { binding, bundle } = prepare;
    const acceptedAt = bundle.orderCommitmentTime;
    const committedAt = DateTime.add(DateTime.makeUnsafe(acceptedAt), { seconds: 7 });
    const row = {
      ...binding,
      bundle: yield* Schema.encodeEffect(Schema.toCodecJson(DirectBundleSchema))(bundle),
      committedAt: DateTime.toDateUtc(committedAt),
      completedAt: null,
      orderId,
      orderNumber,
      snapshot: { acceptedAt, binding, committedAt: DateTime.formatIso(committedAt), orderNumber, orderRef },
    };
    const staff = yield* staffRow(row);
    expect(yield* Effect.isFailure(acceptedOrderExport(row))).toBe(true);
    expect(staff.record).toMatchObject({ number: orderNumber, orderRef, status: 'COMMITTED' });
    expect(staff.record).not.toHaveProperty('counterpartyRef');
    const entry = orderStaffIndexEntry(staff);
    expect(entry.fields.orderId.map((code) => code.value)).toEqual([orderNumber, orderId]);
    expect(entry.related?.buyer).toBeUndefined();
    for (const change of [
      { orderId: 'other' },
      { legalEntityId: 'other' },
      { orderNumber: '0000000042' },
      { bundleHash: 'f'.repeat(64) },
      { submissionId: 'other' },
      {
        bundle: yield* Schema.encodeEffect(Schema.toCodecJson(DirectBundleSchema))({
          ...bundle,
          candidateHash: 'b'.repeat(64),
        }),
      },
    ]) {
      expect(yield* Effect.isFailure(staffRow({ ...row, ...change }))).toBe(true);
      expect(yield* Effect.isFailure(acceptedOrderExport({ ...row, ...change }))).toBe(true);
    }
  }),
);

it.effect('reads a v1 proposal and keeps its approval state separate from the assigned number', () =>
  Effect.gen(function* legacy() {
    const { bundle: source } = makeGatewayConsumptionState(gatewayQuotation, gatewayConfirmation);
    const bundle = { ...source, bundleHash: yield* computeOrderBundleHash(source) };
    const acceptedAt = DateTime.formatIso(bundle.orderCommitmentTime);
    const row = {
      attemptId: 'legacy',
      bundle: yield* Schema.encodeEffect(Schema.toCodecJson(OrderAcceptanceBundleSchema))(bundle),
      bundleHash: bundle.bundleHash,
      bundleId: 'legacy',
      committedAt: DateTime.toDateUtc(bundle.orderCommitmentTime),
      completedAt: DateTime.toDateUtc(bundle.orderCommitmentTime),
      legalEntityId,
      orderId,
      orderNumber,
      snapshot: { acceptedAt, committedAt: acceptedAt },
      submissionId: null,
      tenantId,
    };
    const staff = yield* staffRow(row);
    const exported = yield* acceptedOrderExport(row);
    expect(yield* Effect.isFailure(staffRow({ ...row, bundleHash: 'f'.repeat(64) }))).toBe(true);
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
