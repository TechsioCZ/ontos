import { CustomerProfileSourceRequestSchema } from '@app/commerce-customer-context/api/customer-profile-source';
import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import { computeCanonicalValueHash } from '@app/core-runtime/actions/canonical-value-hash';
import { issueDelegatedGatewayContext } from '@app/shared-contracts/server/gateway-context-api-key';
import type { PgClient } from '@effect/sql-pg';
import { Effect, Redacted, Schema } from 'effect';

import { customerFixtureUuid } from './symmy-c14-customer-native-authority.mts';
import { customerWorkerKey } from './symmy-c14-customer-rules.mts';

const fixtureIdSchema = Schema.String.check(Schema.isUUID()).pipe(
  Schema.brand('CustomerFixtureReferenceId'),
  Schema.decodeTo(Schema.String),
);
const digestSchema = Schema.String.check(Schema.isPattern(/^[a-f\d]{64}$/u));
const idempotencyKeySchema = Schema.String.check(Schema.isMinLength(1)).pipe(
  Schema.brand('NativeIdempotencyKey'),
  Schema.decodeTo(Schema.String),
);
const operationRequirementKeySchema = Schema.String.check(Schema.isMinLength(1)).pipe(
  Schema.brand('OperationRequirementKey'),
  Schema.decodeTo(Schema.String),
);
const ENSURE_ACTION = 'commerce.customer-context.ensure-retail-customer-profile';
const ENSURE_BULK_ACTION = 'commerce.customer-context.ensure-retail-customer-profiles-bulk';
const CustomerNativeProfileInvocationSchema = Schema.Struct({
  actionInvocationId: fixtureIdSchema,
  actionKey: Schema.Literal(ENSURE_ACTION),
  authContextRef: Schema.String,
  idempotencyKey: idempotencyKeySchema,
  principalId: TrustedPrincipalContextSchema.fields.principalId,
  requestHash: digestSchema,
});
const InputSchema = Schema.Struct({
  compositionRevision: digestSchema,
  deliveryId: fixtureIdSchema,
  expectedReadPrincipalId: TrustedPrincipalContextSchema.fields.principalId,
  legalEntityId: fixtureIdSchema,
  moduleApiKey: Schema.Redacted(Schema.String),
  nativeAction: CustomerNativeProfileInvocationSchema,
  operationRequirementKey: operationRequirementKeySchema,
  request: Schema.toEncoded(CustomerProfileSourceRequestSchema),
  shellGatewayBaseUrl: Schema.String,
  tenantId: TrustedPrincipalContextSchema.fields.tenantId,
});

class CustomerFixtureRecoveryUnavailable extends Schema.TaggedError<CustomerFixtureRecoveryUnavailable>()(
  'CustomerFixtureRecoveryUnavailable',
  { reason: Schema.String },
) {}
const unavailable = () =>
  new CustomerFixtureRecoveryUnavailable({
    reason: 'The real Shell did not return the exact original Profile recovery authority',
  });

interface CustomerProfileEffect {
  readonly effectId: string;
  readonly legalEntityId: string;
  readonly tenantId: string;
}

/** The one committed bulk Ensure an effect was sent in, by the call the ledger pinned, and the delivery that sent it. */
export const readCustomerProfileCall = Effect.fn('SymmyC14Customer.readProfileCall')(function* readProfileCall(
  admin: PgClient.PgClient,
  { effectId, legalEntityId, tenantId }: CustomerProfileEffect,
) {
  const [call] = yield* admin`select a.action_invocation_id as "actionInvocationId",
      a.auth_context_ref as "authContextRef",a.principal_id as "principalId",a.request_hash as "requestHash"
    from core.action_invocations a join symmy_integration.job_effects e on e.tenant_id=a.tenant_id
      and e.owner_invocation_id=a.action_invocation_id and e.owner_executor_principal_id=a.principal_id
      and e.owner_auth_context_ref=a.auth_context_ref and e.owner_request_hash=a.request_hash
      and a.idempotency_key=e.owner_call->>'idempotencyKey' and jsonb_exists(e.owner_call->'effectIds',e.effect_id::text)
    where a.tenant_id=${tenantId} and e.effect_id=${effectId} and a.legal_entity_id=${legalEntityId}
      and a.action_key=${ENSURE_BULK_ACTION} and a.status='succeeded'`.pipe(
    Effect.flatMap(
      Schema.decodeUnknownEffect(
        Schema.Tuple([
          Schema.Struct({
            actionInvocationId: fixtureIdSchema,
            authContextRef: Schema.String,
            principalId: TrustedPrincipalContextSchema.fields.principalId,
            requestHash: digestSchema,
          }),
        ]),
      ),
    ),
  );
  const runPrefix = `job:${customerWorkerKey}:run:`;
  if (!call.authContextRef.startsWith(runPrefix)) {
    return yield* unavailable();
  }
  const deliveryId = yield* Schema.decodeUnknownEffect(fixtureIdSchema)(call.authContextRef.slice(runPrefix.length));
  return { ...call, deliveryId };
});

/**
 * A Profile the previous release created: its worker sent every Ensure alone, under the effect id, and its receipt still
 * names that invocation. Such history stays recoverable by the Profile read, which no bulk call is, so the suites that
 * prove the read turn this Profile's committed call of one into it. Only the ledger rows change, never what they prove.
 */
export const recordPreviousReleaseEnsure = Effect.fn('SymmyC14Customer.recordPreviousReleaseEnsure')(
  function* recordPreviousReleaseEnsure(admin: PgClient.PgClient, effect: CustomerProfileEffect) {
    const { effectId, tenantId } = effect;
    const { deliveryId, ...call } = yield* readCustomerProfileCall(admin, effect);
    yield* admin.withTransaction(
      Effect.gen(function* rewriteHistory() {
        // The receipts are append-only for every writer but this disposable database's own superuser.
        yield* admin`set local session_replication_role = replica`;
        yield* admin`update core.action_invocations set action_key=${ENSURE_ACTION},idempotency_key=${effectId}
          where tenant_id=${tenantId} and action_invocation_id=${call.actionInvocationId}`;
        yield* admin`update commerce_customer_context.customer_profile_source_receipts
          set action_invocation_id=${call.actionInvocationId} where tenant_id=${tenantId} and effect_id=${effectId}`;
      }),
    );
    const native = yield* Schema.decodeUnknownEffect(CustomerNativeProfileInvocationSchema)({
      ...call,
      actionKey: ENSURE_ACTION,
      idempotencyKey: effectId,
    });
    return { deliveryId, native };
  },
);

/** Uses real retained delivery/Core evidence; the issuer independently verifies every tuple. */
export const issueCustomerProfileFixtureRecovery = Effect.fn('SymmyC14Customer.issueProfileRecovery')(
  function* issueCustomerProfileFixtureRecovery(input: typeof InputSchema.Type) {
    const request = yield* Schema.decodeUnknownEffect(CustomerProfileSourceRequestSchema)(input.request);
    if (
      request.mode !== 'MINIMAL_RECEIPT' ||
      input.nativeAction.authContextRef !== `job:${customerWorkerKey}:run:${input.deliveryId}`
    ) {
      return yield* unavailable();
    }
    const requestCorrelation = yield* customerFixtureUuid;
    const requestHash = yield* Effect.try({
      catch: unavailable,
      try: () => computeCanonicalValueHash(request),
    });
    const issued = yield* issueDelegatedGatewayContext(
      {
        audience: 'commerce-customer-context',
        compositionRevision: input.compositionRevision,
        exchangeId: yield* customerFixtureUuid,
        legalEntityScope: 'subject',
        subject: {
          _tag: 'RegisteredRecovery',
          declarationKey: 'commerce.customer-context.customer-profile-source.read',
          expectedPrincipalId: input.expectedReadPrincipalId,
          operationRequirementKey: input.operationRequirementKey,
          originalActionKey: input.nativeAction.actionKey,
          originalIdempotencyKey: input.nativeAction.idempotencyKey,
          originalPrincipalId: input.nativeAction.principalId,
          originalRequestHash: input.nativeAction.requestHash,
          requestHash,
          source: {
            _tag: 'HistoricalDelivery',
            deliveryId: input.deliveryId,
            legalEntityId: input.legalEntityId,
            tenantId: input.tenantId,
            workerKey: customerWorkerKey,
          },
        },
      },
      {
        apiKey: input.moduleApiKey,
        baseUrl: input.shellGatewayBaseUrl,
        requestCorrelation,
      },
    );
    if (
      issued.recovery?.originalActionInvocationId !== input.nativeAction.actionInvocationId ||
      issued.machineContext?.principalId !== input.expectedReadPrincipalId
    ) {
      return yield* unavailable();
    }
    return {
      authorization: Redacted.make(`Bearer ${issued.token}`),
      baseUrl: new URL(issued.apiBaseUrl, input.shellGatewayBaseUrl).href,
      compositionRevision: issued.compositionRevision,
      request,
      requestCorrelation,
    };
  },
);
