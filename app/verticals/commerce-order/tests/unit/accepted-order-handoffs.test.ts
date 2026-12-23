import { CommunicationRecipientPrivacySchema } from '@app/communications-contracts/communication-request';
import { PrivacyMeasureSchema, PrivacyOwnerExecutionOutcomeSchema } from '@app/shared-contracts';
import { DateTime, Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { DirectBundleSchema } from '../../shared/domain/direct-order.ts';
import { acceptedOrderHandoff } from '../../src/services/accepted-order-handoffs.ts';
import { directBundleHash } from '../../src/services/direct-order-persistence.ts';
import { directOrderInput } from '../support/direct-order.ts';
import { verifiedScope } from '../support/verified-gateway-scope.ts';

const tenantId = '33333333-3333-4333-8333-333333333333';
const legalEntityId = '22222222-2222-4222-8222-222222222222';
const orderId = 'order:opaque';
const orderNumber = '0000000041';
const grant = { allowed: true, legalEntityId, orderId, tenantId };
const record = Effect.fn('Test.record')(function* record(withPrivacy: boolean) {
  const { prepare } = yield* directOrderInput(verifiedScope({ legalEntityId, tenantId }));
  const { purchase } = prepare.bundle;
  const privacy = yield* Schema.decodeUnknownEffect(CommunicationRecipientPrivacySchema)({
    intendedUse: { ref: 'purchase-confirmation', version: '1' },
    subject: {
      kind: 'PARTY_TARGET',
      operation: 'confirm-order',
      partyRef: {
        moduleId: 'party.registry',
        resourceId: purchase.buyer.partyId,
        resourceType: 'party.registry.party',
      },
    },
  });
  const bundle = withPrivacy
    ? { ...prepare.bundle, purchase: { ...purchase, confirmation: { ...purchase.confirmation, privacy } } }
    : prepare.bundle;
  const binding = { ...prepare.binding, bundleHash: yield* directBundleHash(bundle) };
  const acceptedAt = bundle.orderCommitmentTime;
  const committedAt = DateTime.add(DateTime.makeUnsafe(acceptedAt), { seconds: 7 });
  const orderRef = { moduleId: 'commerce.order', resourceId: orderId, resourceType: 'commerce.order.order', tenantId };
  return {
    bundle,
    row: {
      ...binding,
      bundle: yield* Schema.encodeEffect(Schema.toCodecJson(DirectBundleSchema))(bundle),
      committedAt: DateTime.toDateUtc(committedAt),
      orderId,
      orderNumber,
      snapshot: { acceptedAt, binding, committedAt: DateTime.formatIso(committedAt), orderNumber, orderRef },
    },
  };
});

it.effect('projects only accepted facts for the authorized purpose', () =>
  Effect.gen(function* projections() {
    const {
      bundle: { commercial, purchase },
      row,
    } = yield* record(false);
    const project = (purpose: Parameters<typeof acceptedOrderHandoff>[1]) =>
      acceptedOrderHandoff(row, purpose, { ...grant, purpose });
    const billing = yield* project('BILLING');
    expect(billing).toMatchObject({
      invoiceRecipient: purchase.invoiceRecipient,
      paymentTerms: commercial.payment.resolution,
      pricing: commercial.pricing,
      source: 'ORDER_SNAPSHOT',
    });
    expect(billing).not.toHaveProperty('confirmation');
    const payment = yield* project('PAYMENT');
    expect(payment).toMatchObject({ method: commercial.payment.method, payable: commercial.payable });
    expect(payment).not.toHaveProperty('invoiceRecipient');
    const fulfillment = yield* project('FULFILLMENT');
    expect(fulfillment).toMatchObject({ lines: purchase.lines, offerId: 'offer-1' });
    expect(fulfillment).not.toHaveProperty('payable');
    const erp = yield* project('ERP');
    expect(erp).toMatchObject({ legalEntityId, lines: purchase.lines, orderNumber, prices: commercial.pricing.lines });
    expect(yield* project('ERP')).toEqual(erp);
    expect(yield* project('COMMUNICATIONS')).toMatchObject({ status: 'UNRESOLVED' });
  }),
);

it.effect('rejects missing, denied, mismatched and detached grants or records', () =>
  Effect.gen(function* denied() {
    const { row } = yield* record(false);
    const right = { ...grant, purpose: 'ERP' } as const;
    for (const access of [
      undefined,
      { ...right, allowed: false },
      { ...right, orderId: 'other' },
      { ...right, legalEntityId: 'other' },
      { ...right, purpose: 'PAYMENT' as const },
    ]) {
      expect(yield* Effect.isFailure(acceptedOrderHandoff(row, 'ERP', access))).toBe(true);
    }
    expect(yield* Effect.isFailure(acceptedOrderHandoff({ ...row, bundleHash: 'f'.repeat(64) }, 'ERP', right))).toBe(
      true,
    );
  }),
);

it.effect('preserves original evidence without inferring Privacy permission or erasing immutable copies', () =>
  Effect.gen(function* privacy() {
    const { bundle, row } = yield* record(true);
    const read = () => acceptedOrderHandoff(row, 'COMMUNICATIONS', { ...grant, purpose: 'COMMUNICATIONS' });
    const original = yield* read();
    const { confirmation } = bundle.purchase;
    expect(original).toMatchObject({
      recipient: {
        originalContact: {
          contactRef: { resourceId: confirmation.evidence.id },
          evidence: { contactRevision: confirmation.evidence.revision },
        },
        privacy: confirmation.privacy,
        recipientRef: { resourceId: confirmation.recipientId },
        validAt: confirmation.usedAt,
      },
      status: 'PRIVACY_DECISION_REQUIRED',
    });
    expect(original).not.toHaveProperty('recipient.email');
    const confirmedAt = row.committedAt.toISOString();
    const measure = yield* Schema.decodeUnknownEffect(PrivacyMeasureSchema)({
      expectedEvidenceRefs: [],
      idempotencyKey: 'delete-1',
      intendedOutcome: 'DELETE',
      measureRef: 'measure-1',
      preconditionRefs: [],
      requestedAt: confirmedAt,
      scope: {
        controllerRef: legalEntityId,
        ownerCapability: 'commerce.order',
        requestedScopePartRefs: ['bundle', 'commit'],
        requestedScopeRef: orderId,
        subject: { _tag: 'ANONYMOUS_PRIVACY_CONTEXT', contextRef: 'context-1' },
        tenantId,
        trustedLookupRefs: [orderId],
      },
      sourceDecisionRef: 'decision-1',
      sourceDecisionRevision: '1',
      targetContentRefs: [row.bundleId, orderId],
    });
    const outcome = yield* Schema.decodeUnknownEffect(PrivacyOwnerExecutionOutcomeSchema)({
      affectedContentRefs: [],
      confirmedAt,
      evidenceRefs: [row.bundleHash],
      measureRef: measure.measureRef,
      outcomeRef: 'outcome-1',
      reason: 'immutable-order-records',
      reconciliationRequired: false,
      remainingContentRefs: measure.targetContentRefs,
      scope: measure.scope,
      sourceDecisionRef: measure.sourceDecisionRef,
      sourceDecisionRevision: measure.sourceDecisionRevision,
      status: 'BLOCKED',
    });
    expect(measure.intendedOutcome).toBe('DELETE');
    expect(outcome).toMatchObject({
      affectedContentRefs: [],
      remainingContentRefs: [row.bundleId, orderId],
      status: 'BLOCKED',
    });
    expect(yield* read()).toEqual(original);
  }),
);
