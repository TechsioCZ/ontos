import {
  TenantIdSchema,
  LegalEntityIdSchema,
  PrincipalIdSchema,
} from '../../../packages/core-runtime/src/access/ids.ts';
import { NodeRuntime } from '@effect/platform-node';
import { Config, Console, Effect, Layer, Option, Schema } from 'effect';
import { randomUUID } from 'node:crypto';
import { OutboxPayloadSchema } from '@app/payment/outbox/payment-core-operation-requested-v1';
import {
  makeTestDatabaseFromClient,
  testDatabaseClients,
} from '../../../packages/core-runtime/tests/support/database.ts';
import { makeTestScope, paymentTestRelations } from '../../../verticals/payment/tests/integration/database-fixture.ts';
import {
  nativeHarnessOf,
  nativeBindingFor,
  nativeCollectionFor,
  notificationStores,
  deliverExecution,
  dispatchStateOf,
} from '../../../verticals/payment/tests/support/psp-native-gateway.fixture.ts';
import {
  credentialConfig,
  recordedGatewayAdapters,
  respond,
} from '../../../verticals/payment/tests/support/psp-conformance-provider.fixture.ts';
import { stripeCheckoutSessionObject } from '../../../verticals/payment/tests/fixtures/stripe/stripe-objects.ts';
import { deriveProviderCorrelation } from '../../../verticals/payment/src/integrations/psp/psp-correlation.ts';
import { MessageIntentIdSchema } from '../../../verticals/communications/shared/communication-intake.ts';
import { decideOne, stepOver } from '../../../verticals/communications/tests/support/history-world.ts';
import { intakeWorld } from '../../../verticals/communications/tests/support/intake-world.ts';
import {
  makeRuntimeDatabase,
  nativePlatform,
} from '../../../verticals/communications/tests/support/persistence.fixture.ts';
import { recoverableType } from '../../../verticals/communications/tests/support/recovery-world.ts';
import {
  resendAdapter,
  senderOf,
  variablesOf,
} from '../../../verticals/communications/tests/support/resend-adapter-world.ts';

const phase = Config.String('REHEARSAL_BOUNDARY').pipe(Effect.orDie);
const pause = (boundary: string, point: string) =>
  Effect.gen(function* pauseAtBoundary() {
    if (boundary === point) {
      yield* Console.log(`pause=${point}`);
      yield* Effect.never;
    }
  });
const receive = (boundary: string, key: string, body: string) =>
  Effect.gen(function* provider() {
    yield* pause(boundary, 'before');
    yield* Console.log(`accepted=${JSON.stringify({ body, key })}`);
    yield* pause(boundary, 'during');
  });
const mail = Effect.gen(function* handoff() {
  const boundary = yield* phase;
  const prior = yield* Config.schema(
    Schema.fromJsonString(Schema.Struct({ intentId: MessageIntentIdSchema, tenantId: TenantIdSchema })),
    'REHEARSAL_STATE',
  ).pipe(Config.option);
  const world = yield* intakeWorld(yield* makeRuntimeDatabase(), {
    recipients: ['customer-1'],
    tenantId: Option.isSome(prior) ? prior.value.tenantId : randomUUID(),
    types: [recoverableType()],
    withTemplates: Option.isNone(prior),
  });
  const { intentId } = Option.isSome(prior) ? prior.value : yield* decideOne(world);
  yield* Console.log(`state=${JSON.stringify({ intentId, tenantId: world.tenantId })}`);
  const adapter = resendAdapter((request) =>
    receive(boundary, request.headers['idempotency-key'] ?? '', '').pipe(
      Effect.as(Response.json({ id: randomUUID() })),
    ),
  );
  const result = yield* stepOver(world, adapter.deployed(variablesOf(senderOf(world.tenantId))), intentId);
  yield* Console.log(`result=${result.kind}`);
});
const scopeSchema = Schema.Struct({
  legalEntityId: LegalEntityIdSchema,
  principalId: PrincipalIdSchema,
  tenantId: TenantIdSchema,
});
const paymentState = Schema.fromJsonString(
  Schema.Struct({
    collect: OutboxPayloadSchema,
    scope: scopeSchema,
  }),
);
const payment = Effect.gen(function* execute() {
  const boundary = yield* phase;
  const prior = yield* Config.schema(paymentState, 'REHEARSAL_STATE').pipe(Config.option);
  const { runtime } = yield* testDatabaseClients;
  const scope = Option.isSome(prior)
    ? prior.value.scope
    : yield* Schema.decodeUnknownEffect(scopeSchema)(yield* makeTestScope);
  const harness = nativeHarnessOf(yield* makeTestDatabaseFromClient(runtime, paymentTestRelations), runtime, scope);
  const ref = 'stripe.native.conformance';
  const collect = Option.isSome(prior)
    ? prior.value.collect
    : yield* nativeCollectionFor(harness, yield* nativeBindingFor(harness, 'STRIPE', ref), 159_950);
  yield* Console.log(`state=${yield* Schema.encodeEffect(paymentState)({ collect, scope })}`);
  const credentials = credentialConfig({
    [ref]: {
      family: 'STRIPE',
      secretKey: ['sk', 'test', 'c17', 'native', 'not', 'a', 'key'].join('_'),
      webhookSigningSecret: 'whsec_c17_native_not_a_secret',
    },
  });
  const route = 'POST https://api.stripe.com/v1/checkout/sessions';
  const answer = stripeCheckoutSessionObject({
    orderReference: deriveProviderCorrelation(collect.operationId).orderReference,
    paymentIntent: null,
    paymentStatus: 'unpaid',
    status: 'open',
  });
  const step = yield* recordedGatewayAdapters({ [route]: [respond(200, JSON.stringify(answer))] }, (request) =>
    receive(boundary, request.headers['idempotency-key'] ?? '', request.body),
  ).pipe(Effect.provideContext(credentials));
  const exit = yield* deliverExecution(harness, collect, step.adapters).pipe(Effect.provideContext(credentials));
  yield* exit;
  const state = yield* dispatchStateOf(harness, collect.operationId);
  yield* Console.log(`result=${Option.getOrThrow(state)[0]}`);
});
NodeRuntime.runMain(
  Effect.gen(function* run() {
    yield* (yield* Config.String('REHEARSAL_OWNER')) === 'mail' ? mail : payment;
    yield* pause(yield* phase, 'after');
  }).pipe(Effect.scoped, Effect.provide(Layer.merge(nativePlatform, notificationStores))),
);
