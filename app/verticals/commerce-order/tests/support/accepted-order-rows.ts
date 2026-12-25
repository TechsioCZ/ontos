import type { PgClient } from '@effect/sql-pg';
import { Effect, Schema } from 'effect';

import { OrderAcceptanceBundleSchema } from '../../shared/domain/order-commitment.ts';
import type { OrderAcceptanceBundle } from '../../shared/domain/order-commitment.ts';
import { hashOrderIdentity } from '../../src/services/order-commitment-persistence.ts';
import {
  storedApprovalEvidence,
  gatewayOrderRef,
  gatewayRequestRef,
  gatewayBuyerPrincipalId,
  gatewayLegalEntityId,
  gatewayTenantId,
} from './order-approval-gateway-state.ts';

/*
 * An accepted Order written as Commerce Order's own rows (Bundle, Attempt, Order), for a composed suite of another
 * Tenant. The Bundle is the module's own Acceptance Bundle fixture, re-homed to that Tenant, with the addresses,
 * instructions and line the suite states. No checkout runs here: a suite that uses this proves what is read from an
 * accepted Order, not how one comes to be.
 */

const JsonRecordSchema = Schema.Record(Schema.String, Schema.Json);
type JsonRecord = typeof JsonRecordSchema.Type;
const decodeRecord = Schema.decodeUnknownEffect(JsonRecordSchema);

export interface AcceptedOrderStatement {
  readonly billingAddress: Readonly<Record<string, string>>;
  readonly buyerPrincipalId: string;
  /** The delivery method the buyer selected, which the ERP reads as the carrier. */
  readonly carrier: string;
  readonly deliveryAddress: Readonly<Record<string, string>>;
  readonly legalEntityId: string;
  /** What every line states besides the fixture's amounts: its Catalog selection, quantity and Tax occurrence. */
  readonly line: JsonRecord;
  readonly orderInstructions: JsonRecord;
  /** The buyer's customer profile, when the suite states one of its own. */
  readonly profileRef?: JsonRecord;
  readonly tenantId: string;
}

/**
 * The Bundle of one accepted Order of `statement.buyerPrincipalId`, from the gateway fixture's Bundle
 * (`makeGatewayConsumptionState(gatewayQuotation, gatewayConfirmation).bundle`).
 */
export const makeAcceptedOrderBundle = Effect.fn('AcceptedOrderRows.bundle')(function* makeBundle(
  gatewayBundle: OrderAcceptanceBundle,
  statement: AcceptedOrderStatement,
) {
  const fixture = yield* Schema.encodeEffect(Schema.fromJsonString(OrderAcceptanceBundleSchema))(gatewayBundle);
  const rehomed = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(JsonRecordSchema))(
    fixture
      .replaceAll(gatewayTenantId, statement.tenantId)
      .replaceAll(gatewayLegalEntityId, statement.legalEntityId)
      .replaceAll(gatewayBuyerPrincipalId, statement.buyerPrincipalId),
  );
  const stated = yield* decodeRecord(rehomed['proposal']);
  const identity = yield* decodeRecord(stated['identity']);
  const lines = yield* Schema.decodeUnknownEffect(Schema.Array(JsonRecordSchema))(stated['lines']);
  const proposal = {
    ...stated,
    deliveryDestination: {
      ...(yield* decodeRecord(stated['deliveryDestination'])),
      address: statement.deliveryAddress,
      method: statement.carrier,
    },
    identity: statement.profileRef === undefined ? identity : { ...identity, profileRef: statement.profileRef },
    invoiceRecipient: { ...(yield* decodeRecord(stated['invoiceRecipient'])), address: statement.billingAddress },
    lines: lines.map((line) => ({ ...line, ...statement.line })),
    orderInstructions: statement.orderInstructions,
  };
  return { ...rehomed, proposal };
});

/** A committed Order with the Bundle and Attempt it hangs on. */
export const seedAcceptedOrder = Effect.fn('AcceptedOrderRows.seed')(function* seedAcceptedOrder(
  admin: PgClient.PgClient,
  order: {
    readonly bundle: JsonRecord;
    readonly buyerPrincipalId: string;
    readonly committedAt: typeof OrderAcceptanceBundleSchema.fields.orderCommitmentTime.Encoded;
    readonly legalEntityId: string;
    readonly tenantId: string;
  } & (
    | { readonly key: string; readonly orderNumber?: string }
    | { readonly key?: never; readonly orderNumber: string }
  ),
) {
  const { committedAt, tenantId } = order;
  const key = order.key ?? order.orderNumber;
  const scope = [tenantId, order.legalEntityId];
  const { bundleHash: _originalHash, ...facts } = order.bundle;
  const approvalRequestRef = { ...gatewayRequestRef, resourceId: `request-${key}`, tenantId };
  const bundleRef = {
    ...gatewayOrderRef,
    resourceId: `bundle-${key}`,
    resourceType: 'commerce.order.acceptance-bundle',
    tenantId,
  };
  const identity = {
    ...facts,
    approvalRequestRef,
    bundleRef,
    bundleVersion: 'order-acceptance-bundle.v1',
    buyerPrincipalId: order.buyerPrincipalId,
    legalEntityId: order.legalEntityId,
    orderCommitmentTime: committedAt,
  };
  const bundleHash = yield* hashOrderIdentity(identity);
  yield* admin.unsafe(
    'insert into commerce_order.acceptance_bundles(tenant_id,legal_entity_id,bundle_id,buyer_principal_id,approval_request_id,bundle_hash,snapshot) values($1,$2,$3,$4,$5,$6,$7::jsonb)',
    [
      ...scope,
      `bundle-${key}`,
      order.buyerPrincipalId,
      `request-${key}`,
      bundleHash,
      JSON.stringify({ ...identity, bundleHash }),
    ],
  );
  yield* admin.unsafe(
    "insert into commerce_order.commitment_attempts(tenant_id,legal_entity_id,attempt_id,bundle_id,bundle_hash,buyer_principal_id,commitment_correlation_id,created_at,updated_at,revision,status) values($1,$2,$3,$4,$5,$6,$3,now(),now(),1,'READY')",
    [...scope, `attempt-${key}`, `bundle-${key}`, bundleHash, order.buyerPrincipalId],
  );
  const binding = {
    attemptRef: {
      ...gatewayOrderRef,
      resourceId: `attempt-${key}`,
      resourceType: 'commerce.order.commitment-attempt',
      tenantId,
    },
    bundleHash,
    bundleRef,
    bundleVersion: identity.bundleVersion,
  };
  const columns = order.orderNumber === undefined ? '' : ',order_number,committed_at';
  const parameters = order.orderNumber === undefined ? '' : ',$7,$8';
  yield* admin.unsafe(
    `insert into commerce_order.committed_orders(tenant_id,legal_entity_id,order_id,attempt_id,approval_request_id,snapshot${columns}) values($1,$2,$3,$4,$5,$6::jsonb${parameters})`,
    [
      ...scope,
      `order-${key}`,
      `attempt-${key}`,
      `request-${key}`,
      JSON.stringify({
        acceptedAt: identity.orderCommitmentTime,
        approvalRequestRef,
        binding,
        ...storedApprovalEvidence(order.buyerPrincipalId, `attempt-${key}`, approvalRequestRef, binding),
        committedAt,
        consumptionIntent: `consume:${key}`,
        orderRef: { ...gatewayOrderRef, resourceId: `order-${key}`, tenantId },
      }),
      ...(order.orderNumber === undefined ? [] : [order.orderNumber, committedAt]),
    ],
  );
  yield* admin.unsafe(
    'insert into commerce_order.consumption_obligations(tenant_id,legal_entity_id,order_id,consumption_intent) values($1,$2,$3,$4)',
    [...scope, `order-${key}`, `consume:${key}`],
  );
});
