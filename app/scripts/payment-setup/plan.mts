import { Effect, Predicate, Redacted, Schema } from 'effect';

import { ConfigureGatewayEnablementPayloadSchema } from '../../verticals/payment/shared/actions/configure-gateway-enablement.ts';
import { ConfigurePaymentMethodEnablementPayloadSchema } from '../../verticals/payment/shared/actions/configure-payment-method-enablement.ts';
import { ConfigurePaymentSourceAuthorityPayloadSchema } from '../../verticals/payment/shared/actions/configure-payment-source-authority.ts';
import { ConfigureProviderAccountBindingPayloadSchema } from '../../verticals/payment/shared/actions/configure-provider-account-binding.ts';
import type { GatewayConfigurationResponse } from '../../verticals/payment/shared/apis/gateway-configuration.ts';
import { ProviderBindingRouteKeySchema } from '../../verticals/payment/shared/apis/provider-binding-route.ts';
import {
  PaymentCustomerConfigurationIdSchema,
  PaymentLegalEntityIdSchema,
  PaymentPrincipalIdSchema,
  PaymentTenantIdSchema,
} from '../../verticals/payment/shared/domain/payment-identifiers.ts';
import { GatewayHttpsUrlSchema } from '../../verticals/payment/shared/domain/psp-configuration.ts';
import { PAYMENT_GATEWAY_RELAY_PATH_PREFIX } from '../../verticals/payment/shared/payment-gateway-relay.ts';

export class SetupRefused extends Schema.TaggedError<SetupRefused>()('SetupRefused', { reason: Schema.String }) {}
export const refuse = (reason: string) => new SetupRefused({ reason });

const TargetSchema = Schema.Struct({
  customerConfigurationId: PaymentCustomerConfigurationIdSchema,
  legalEntityId: PaymentLegalEntityIdSchema,
  returnUrl: GatewayHttpsUrlSchema,
  shellUrl: GatewayHttpsUrlSchema,
  sourcePrincipalId: PaymentPrincipalIdSchema,
  tenantId: PaymentTenantIdSchema,
});
export type Target = typeof TargetSchema.Type;
export const validateTarget = Effect.fn('StripeSetup.validateTarget')(function* validateTarget(
  input: typeof TargetSchema.Encoded,
) {
  const target = yield* Schema.decodeUnknownEffect(TargetSchema)(input);
  const shell = yield* Schema.decodeUnknownEffect(Schema.URLFromString)(target.shellUrl);
  const browser = yield* Schema.decodeUnknownEffect(Schema.URLFromString)(target.returnUrl);
  if (
    shell.origin !== target.shellUrl ||
    browser.username !== '' ||
    browser.password !== '' ||
    browser.searchParams.has('r') ||
    target.returnUrl.includes('#') ||
    target.returnUrl.length + '?r='.length + 22 > 2000
  ) {
    return yield* refuse(
      'Use the exact HTTPS Shell origin and a return URL without credentials, fragment or r parameter.',
    );
  }
  return target;
});

export const testKey = (raw: string) =>
  /^(?:sk|rk|rkcs)_test_[A-Za-z0-9]+$/u.test(raw.trim())
    ? Effect.succeed(Redacted.make(raw.trim()))
    : Effect.fail(refuse('Only Stripe TEST keys are accepted.'));

const reason = 'Configure Stripe TEST Checkout';
export const secretRefFor = (target: Target) => `stripe.test.${target.tenantId}.${target.legalEntityId}`;
export const createBinding = (target: Target, accountId: string) =>
  Schema.decodeUnknownEffect(ConfigureProviderAccountBindingPayloadSchema)({
    change: {
      _tag: 'CREATE',
      environment: 'SANDBOX',
      merchantIdentity: { _tag: 'STRIPE', accountId },
      reason,
      secretRef: secretRefFor(target),
    },
  });

/** Never select a different account, replace an existing gateway or turn a live gateway on indirectly. */
export const setupPlan = Effect.fn('StripeSetup.plan')(function* setupPlan(
  target: Target,
  accountId: string,
  configuration: GatewayConfigurationResponse,
) {
  const { bindings, enablements, onlineGatewayMethod } = configuration;
  if (
    configuration.truncated ||
    enablements.some(
      (row) =>
        row.customerConfigurationId !== target.customerConfigurationId || (row.enabled && row.environment === 'LIVE'),
    )
  ) {
    return yield* refuse('Incomplete, out-of-scope or live gateway configuration.');
  }
  const current = bindings.filter(
    (row) => row.providerFamily === 'STRIPE' && row.environment === 'SANDBOX' && row.status === 'CURRENT',
  );
  const [binding] = current;
  const gateway = enablements.find((row) => row.providerFamily === 'STRIPE');
  if (
    gateway !== undefined &&
    (gateway.environment !== 'SANDBOX' ||
      gateway.bindingId !== binding?.bindingId ||
      gateway.returnUrl !== target.returnUrl ||
      !gateway.enabled)
  ) {
    return yield* refuse('Refusing to replace or reactivate an existing Stripe gateway.');
  }
  if (binding === undefined) {
    return { _tag: 'Create', payload: yield* createBinding(target, accountId) } as const;
  }
  if (
    current.length !== 1 ||
    !Predicate.isTagged(binding.merchantIdentity, 'STRIPE') ||
    binding.merchantIdentity.accountId !== accountId ||
    binding.currentCredentialRevision !== 1
  ) {
    return yield* refuse('The existing TEST binding has another merchant or a rotated credential.');
  }
  const prefix = `${target.shellUrl}${PAYMENT_GATEWAY_RELAY_PATH_PREFIX}/notifications/stripe/${target.tenantId}/`;
  if (
    !binding.notificationUrl.startsWith(prefix) ||
    !Schema.is(ProviderBindingRouteKeySchema)(binding.notificationUrl.slice(prefix.length))
  ) {
    return yield* refuse('Payment did not issue a Stripe route on the selected Shell and Tenant.');
  }
  const { environment, providerAccountRef } = binding;
  const families = ['GATEWAY_OUTCOME', 'REFUND_EXECUTION'] as const;
  const authorities = yield* Effect.all(
    families.map((factFamily) =>
      Schema.decodeUnknownEffect(ConfigurePaymentSourceAuthorityPayloadSchema)({
        factFamily,
        method: 'ONLINE_GATEWAY',
        reason,
        refundRoute: factFamily === 'REFUND_EXECUTION',
        source: { accountRef: providerAccountRef, environment, sourceKind: 'PAYMENT_GATEWAY', sourceSystem: 'STRIPE' },
        status: 'ACTIVE',
        submitterPrincipalIds: [target.sourcePrincipalId],
      }),
    ),
  );
  const gatewayPayload = yield* Schema.decodeUnknownEffect(ConfigureGatewayEnablementPayloadSchema)({
    customerConfigurationId: target.customerConfigurationId,
    enabled: true,
    environment,
    providerAccountRef,
    reason,
    returnUrl: target.returnUrl,
  });
  const method = {
    customerConfigurationId: target.customerConfigurationId,
    enabled: true,
    method: 'ONLINE_GATEWAY',
    reason,
  };
  const methodPayload = yield* Schema.decodeUnknownEffect(ConfigurePaymentMethodEnablementPayloadSchema)(
    onlineGatewayMethod === undefined ? method : { ...method, expectedRevision: onlineGatewayMethod.revision },
  );
  return {
    _tag: 'Bound',
    authorities,
    binding,
    gateway: gateway === undefined ? gatewayPayload : undefined,
    method: onlineGatewayMethod?.enabled === true ? undefined : methodPayload,
  } as const;
});
