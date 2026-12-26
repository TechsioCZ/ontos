#!/usr/bin/env node
import { createHash } from 'node:crypto';

import { NodeServices } from '@effect/platform-node';
import { Config, Console, Effect, Exit, FileSystem, Layer, Predicate, Schema } from 'effect';
import { Command, Flag } from 'effect/cli';
import { FetchHttpClient } from 'effect/http';

import {
  ConfigureGatewayEnablementPayloadSchema,
  ConfigureGatewayEnablementResultSchema,
} from '../../verticals/payment/shared/actions/configure-gateway-enablement.ts';
import {
  ConfigurePaymentMethodEnablementPayloadSchema,
  ConfigurePaymentMethodEnablementResultSchema,
} from '../../verticals/payment/shared/actions/configure-payment-method-enablement.ts';
import {
  ConfigurePaymentSourceAuthorityPayloadSchema,
  ConfigurePaymentSourceAuthorityResultSchema,
} from '../../verticals/payment/shared/actions/configure-payment-source-authority.ts';
import {
  ConfigureProviderAccountBindingPayloadSchema,
  ConfigureProviderAccountBindingResultSchema,
} from '../../verticals/payment/shared/actions/configure-provider-account-binding.ts';
import {
  GatewayConfigurationRequestSchema,
  GatewayConfigurationResponseSchema,
} from '../../verticals/payment/shared/apis/gateway-configuration.ts';
import { connectSeedClient } from '../demo/seed-client.mts';
import type { SeedClient, SeedWriteCheckpoint } from '../demo/seed-client.mts';
import { refuse, secretRefFor, SetupRefused, setupPlan, testKey, validateTarget } from './plan.mts';
import type { Target } from './plan.mts';
import { ensureWebhook, stripeAccount } from './webhook.mts';

const checkpointFor =
  (target: Target): SeedWriteCheckpoint =>
  (audience, path, payload) =>
    Effect.succeed(
      `stripe-test-${createHash('sha256').update([target.tenantId, target.legalEntityId, audience, path, payload].join('\n')).digest('hex')}`,
    );

const readPlan = (client: SeedClient, target: Target, accountId: string) =>
  client
    .call(
      'payment',
      '/reads/gateway-configuration',
      GatewayConfigurationRequestSchema,
      { customerConfigurationId: target.customerConfigurationId },
      GatewayConfigurationResponseSchema,
    )
    .pipe(Effect.flatMap((configuration) => setupPlan(target, accountId, configuration)));

const prepare = Effect.fn('StripeSetup.prepare')(function* prepare(
  client: SeedClient,
  target: Target,
  accountId: string,
  enable: boolean,
) {
  const plan = yield* readPlan(client, target, accountId);
  if (Predicate.isTagged(plan, 'Bound')) {
    return plan;
  }
  if (enable) {
    return yield* refuse('Prepare the binding and webhook with --apply before --enable.');
  }
  const created = yield* client.call(
    'payment',
    '/payment/actions/configure-provider-account-binding',
    ConfigureProviderAccountBindingPayloadSchema,
    plan.payload,
    ConfigureProviderAccountBindingResultSchema,
    true,
  );
  // Only the governed Read returns Payment's notification URL, never the CREATE result.
  const current = yield* readPlan(client, target, accountId);
  if (!Predicate.isTagged(current, 'Bound') || current.binding.bindingId !== created.binding.bindingId) {
    return yield* refuse('The newly created binding is not current.');
  }
  return current;
});

const command = Command.make(
  'payment-setup',
  {
    apply: Flag.Boolean('apply').pipe(
      Flag.withDefault(false),
      Flag.withDescription('Prepare the binding and webhook. Without this flag the plan is offline.'),
    ),
    customerConfigurationId: Flag.String('customer-configuration-id'),
    enable: Flag.Boolean('enable').pipe(
      Flag.withDefault(false),
      Flag.withDescription(
        'With --apply, enable only after installing the TEST key and saved webhookSigningSecret on Payment and its worker.',
      ),
    ),
    legalEntityId: Flag.String('legal-entity-id'),
    returnUrl: Flag.String('return-url'),
    shellUrl: Flag.String('shell-origin'),
    sourcePrincipalId: Flag.String('source-principal-id').pipe(
      Flag.withDescription('Tenant system principal registered for payment.source-ingress, not the relay or driver.'),
    ),
    stripeKeyFile: Flag.String('stripe-key-file'),
    tenantId: Flag.String('tenant-id'),
    webhookFile: Flag.String('webhook-file').pipe(
      Flag.withDescription(
        'New private JSON file outside the checkout for endpointId and webhookSigningSecret. Reuse this path on every run.',
      ),
    ),
  },
  ({ apply, enable, stripeKeyFile, webhookFile, ...input }) =>
    Effect.gen(function* setupStripe() {
      const target = yield* validateTarget(input);
      const fs = yield* FileSystem.FileSystem;
      const key = yield* fs.readFileString(stripeKeyFile).pipe(Effect.flatMap(testKey));
      if (!apply) {
        return yield* Console.log(
          `Dry run: ${target.tenantId} / ${target.legalEntityId} / ${target.customerConfigurationId}. Stripe SANDBOX only.`,
          enable
            ? 'Check the prepared webhook and receipt, then configure the outcome and refund authorities, Stripe gateway and ONLINE_GATEWAY method.'
            : 'Prepare the provider binding and Stripe webhook. Save the signing secret to a new mode-600 file. No enablement.',
          `Provider credential reference: ${secretRefFor(target)}. No network calls or writes.`,
        );
      }
      const email = yield* Config.String('ONTOS_PAYMENT_SETUP_EMAIL');
      const password = yield* Config.Redacted('ONTOS_PAYMENT_SETUP_PASSWORD');
      const account = yield* stripeAccount(key);
      const client = yield* Effect.acquireRelease(
        connectSeedClient(target, email, password, checkpointFor(target)),
        (session) => session.signOut.pipe(Effect.ignore),
      );
      const plan = yield* prepare(client, target, account.id, enable);
      yield* ensureWebhook(key, plan.binding, webhookFile, enable);
      if (!enable) {
        return yield* Console.log(
          `Stripe TEST prepared. Install ONTOS_PAYMENT_PROVIDER_CREDENTIALS under ${secretRefFor(target)} on Payment and its worker, then rerun with --apply --enable.`,
        );
      }
      if (plan.gateway !== undefined) {
        for (const authority of plan.authorities) {
          yield* client.call(
            'payment',
            '/payment/actions/configure-payment-source-authority',
            ConfigurePaymentSourceAuthorityPayloadSchema,
            authority,
            ConfigurePaymentSourceAuthorityResultSchema,
            true,
          );
        }
        yield* client.call(
          'payment',
          '/payment/actions/configure-gateway-enablement',
          ConfigureGatewayEnablementPayloadSchema,
          plan.gateway,
          ConfigureGatewayEnablementResultSchema,
          true,
        );
      }
      if (plan.method !== undefined) {
        yield* client.call(
          'payment',
          '/payment/actions/configure-payment-method-enablement',
          ConfigurePaymentMethodEnablementPayloadSchema,
          plan.method,
          ConfigurePaymentMethodEnablementResultSchema,
          true,
        );
      }
      const checked = yield* readPlan(client, target, account.id);
      if (
        !Predicate.isTagged(checked, 'Bound') ||
        checked.binding.bindingId !== plan.binding.bindingId ||
        checked.gateway !== undefined ||
        checked.method !== undefined
      ) {
        return yield* refuse('Payment did not confirm both enablements.');
      }
      return yield* Console.log('Stripe TEST gateway and ONLINE_GATEWAY method enabled.');
    }).pipe(
      Effect.scoped,
      Effect.tapError((failure) =>
        Console.error(
          Schema.is(SetupRefused)(failure)
            ? failure.reason
            : `Payment setup stopped (${failure._tag}). Credentials and response bodies withheld.`,
        ),
      ),
    ),
).pipe(
  Command.withDescription(
    'Set up Stripe TEST on a fresh payment.core binding. Apply uses ONTOS_PAYMENT_SETUP_EMAIL and ONTOS_PAYMENT_SETUP_PASSWORD for the Shell operator. Run --apply, install credentials, then --apply --enable.',
  ),
);

if (import.meta.main) {
  const http = FetchHttpClient.layer.pipe(
    Layer.provide(Layer.succeed(FetchHttpClient.RequestInit, { cache: 'no-store', redirect: 'error' })),
  );
  const exit = await Effect.runPromiseExit(
    Command.run(command, { version: '1.0.0' }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, http))),
  );
  process.exitCode = Exit.isFailure(exit) ? 1 : 0;
}
