import type { PgClient } from '@effect/sql-pg';
import { Effect, Schema } from 'effect';

import { OrderAcceptanceBundleSchema } from '../../shared/domain/order-commitment.ts';
import type { OrderAcceptanceBundle } from '../../shared/domain/order-commitment.ts';
import { gatewayBuyerPrincipalId, gatewayLegalEntityId, gatewayTenantId } from './order-approval-gateway-state.ts';

/*
 * An accepted Order written as Commerce Order's own rows (Bundle, Attempt, Order), for a composed suite of another
 * Tenant. The Bundle is the module's own Acceptance Bundle fixture, re-homed to that Tenant, with the addresses,
 * instructions and line the suite states. No checkout runs here: a suite that uses this proves what is read from an
 * accepted Order, not how one comes to be.
 */

const JsonRecordSchema = Schema.Record(Schema.String, Schema.Json);
type JsonRecord = typeof JsonRecordSchema.Type;
const decodeRecord = Schema.decodeUnknownEffect(JsonRecordSchema);
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Json));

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
    readonly committedAt: string;
    readonly legalEntityId: string;
    readonly orderNumber: string;
    readonly tenantId: string;
  },
) {
  const { buyerPrincipalId, committedAt, legalEntityId, orderNumber, tenantId } = order;
  const hash = 'a'.repeat(64);
  const snapshot = yield* encodeJson(order.bundle);
  const times = yield* encodeJson({ acceptedAt: committedAt, committedAt });
  const [bundleId, attemptId, orderId, requestId] = ['bundle', 'attempt', 'order', 'request'].map(
    (kind) => `${kind}-${orderNumber}`,
  );
  yield* admin`insert into commerce_order.acceptance_bundles(tenant_id,legal_entity_id,bundle_id,buyer_principal_id,approval_request_id,bundle_hash,snapshot)
    values(${tenantId},${legalEntityId},${bundleId},${buyerPrincipalId},${requestId},${hash},${snapshot}::jsonb)`;
  yield* admin`insert into commerce_order.commitment_attempts(tenant_id,legal_entity_id,attempt_id,bundle_id,bundle_hash,buyer_principal_id,commitment_correlation_id,created_at,updated_at,revision,status)
    values(${tenantId},${legalEntityId},${attemptId},${bundleId},${hash},${buyerPrincipalId},${attemptId},now(),now(),1,'READY')`;
  yield* admin`insert into commerce_order.committed_orders(tenant_id,legal_entity_id,order_id,attempt_id,approval_request_id,snapshot,order_number,committed_at)
    values(${tenantId},${legalEntityId},${orderId},${attemptId},${requestId},${times}::jsonb,${orderNumber},${committedAt}::timestamptz)`;
});
