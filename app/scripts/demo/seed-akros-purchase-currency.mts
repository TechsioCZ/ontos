/** Operator stage provisioning after AKROS market settings and associations, before storefront verification.
 * Run from the deployed app with the existing ONTOS_AKROS_DESTINATION_PASSWORD operator environment.
 * No HTTP write endpoint exists for this Action: bind the native runtime to the approved Customer Context owner.
 */
import { randomUUID } from 'node:crypto';
import { ActionRuntime, makeActionRuntimeLive, makeReadRuntimeLive } from '@app/core-runtime';
import { ActionRepositoryLive } from '@app/core-runtime/actions/runtime-wiring';
import {
  ActiveApplicationCompositionService,
  loadCheckedActiveApplicationComposition,
} from '@app/core-runtime/modules/active-application-composition';
import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { Config, ConfigProvider, Console, Context, DateTime, Effect, Exit, Layer, Redacted, Schema } from 'effect';
import { Command, Flag } from 'effect/cli';
import { FetchHttpClient } from 'effect/http';
import { AuthConfig } from '../../apps/shell-super-app/api/auth/config.ts';
import {
  PurchaseCurrencyPolicyCurrentRequestSchema,
  PurchaseCurrencyPolicyCurrentResponseSchema,
} from '../../verticals/commerce-customer-context/shared/apis/purchase-currency-policy-current.ts';
import { PurchaseCurrencyPolicyAdministrationPayloadSchema } from '../../verticals/commerce-customer-context/shared/domain/customer-commerce-policy-administration.ts';
import { administerPurchaseCurrencyPolicyAction } from '../../verticals/commerce-customer-context/src/actions/administer-purchase-currency-policy.action.ts';
import { commerceCustomerContextRegistration } from '../../verticals/commerce-customer-context/vertical.registration.ts';
import { ProcessDatabasePoolsLive } from '../zerops/process-database-pools.mts';
import {
  requireAgentSetupAuthority,
  selectAgentOperatorCompany,
  retainAgentOperatorSessionCookies,
} from './agent-operator-session.mts';
import { AgentProfileOperatorLive, authenticateAgentProfileOperator } from './agent-profile-operator.mts';
import { currencyPlan } from './akros-currency-plan.mts';
import {
  akrosCopyDestination,
  akrosPlaygroundAccounts,
  akrosPlaygroundStorefrontAppId,
  canonicalCopyJson,
  copyDigest,
  readCopyCatalog,
  readCopyRecords,
} from './akros-playground-copy.mts';
import { demoId } from './fixture-ids.mts';
import { ownerClientForSession, DemoSeedError } from './seed-client.mts';
import type { SeedClient } from './seed-client.mts';

import { composeCurrentPurchaseCurrencyPolicy } from '../../verticals/commerce-customer-context/src/integrations/purchase-currency-policy.ts';
import type { PurchaseCurrencyPolicyAdministrationPayload } from '../../verticals/commerce-customer-context/shared/domain/customer-commerce-policy-administration.ts';

import { AuthenticationService } from '../../apps/shell-super-app/api/auth/service.ts';

import { ensureAkrosPricingSupport } from './akros-pricing-support.mts';
import { pricingRegistration } from '../../verticals/pricing/vertical.registration.ts';

const fail = (reason: string) => new DemoSeedError({ reason });
const storefrontId = akrosPlaygroundStorefrontAppId;
const sellingLegalEntityId = akrosCopyDestination.legalEntityId;
export const discover = (client: Pick<SeedClient, 'call'>) =>
  Effect.gen(function* observeCurrencies() {
    const catalog = yield* readCopyCatalog(client);
    const records = yield* readCopyRecords(client, {
      limit: 0,
      markets: true,
      ordersLimit: 0,
      summary: true,
    });
    const markets = [];
    const codes = new Set<string>();
    for (const association of catalog.associations.filter(
      (item) =>
        item.channel === 'B2C' &&
        item.storefrontRef.appId === storefrontId &&
        item.sellingLegalEntityRef.resourceId === sellingLegalEntityId,
    )) {
      const commerceMarketId = association.marketRef.resourceId;
      const definitions = catalog.markets.filter((m) => m.marketRef.resourceId === commerceMarketId);
      const [definition] = definitions;
      if (
        definitions.length !== 1 ||
        !definition ||
        definition.sellingLegalEntityRef.resourceId !== sellingLegalEntityId
      ) {
        return yield* fail('Missing AKROS market definition');
      }
      if (definition.lifecycle !== 'ACTIVE') {
        continue;
      }
      if (
        association.marketRef.tenantId !== akrosCopyDestination.tenantId ||
        definition.marketRef.tenantId !== akrosCopyDestination.tenantId ||
        codes.has(definition.marketCode) ||
        !definition.channels.includes('B2C')
      ) {
        return yield* fail('Wrong tenant or inactive AKROS market');
      }
      const settings = records.markets?.filter((m) => m.marketId === commerceMarketId);
      const [setting] = settings ?? [];
      if (
        !setting ||
        settings?.length !== 1 ||
        setting.marketCode !== definition.marketCode ||
        !/^[A-Z]{3}$/u.test(setting.currency)
      ) {
        return yield* fail(`Missing or ambiguous AKROS market settings: ${definition.marketCode}`);
      }
      codes.add(definition.marketCode);
      markets.push({
        channelId: association.channel,
        commerceMarketId,
        currency: setting.currency,
        sellingLegalEntityId,
        storefrontId,
      });
    }
    if (markets.length === 0 || new Set(markets.map((m) => m.commerceMarketId)).size !== markets.length) {
      return yield* fail('Missing AKROS B2C markets');
    }
    return markets.toSorted((a, b) => a.commerceMarketId.localeCompare(b.commerceMarketId));
  });
const observe = (client: Pick<SeedClient, 'call'>, markets: Effect.Success<ReturnType<typeof discover>>) =>
  Effect.gen(function* observePolicy() {
    const at = DateTime.formatIso(yield* DateTime.now);
    const policy = yield* client.call(
      'commerce-customer-context',
      '/reads/purchase-currency-policy-current',
      PurchaseCurrencyPolicyCurrentRequestSchema,
      { at },
      PurchaseCurrencyPolicyCurrentResponseSchema,
    );
    const generation = Number(
      /^PURCHASE_CURRENCY:(?<generation>\d+)$/u.exec(policy.completeness.ownerRevision)?.groups?.['generation'],
    );
    if (
      policy.completeness.nextApplicabilityBoundary !== undefined ||
      !Number.isSafeInteger(generation) ||
      policy.completeness.observedAt !== at ||
      policy.completeness.scope.predicateRef !== 'commerce.customer-context.policy.purchase_currency.current'
    ) {
      return yield* fail('Missing purchase currency generation or scheduled change');
    }
    const { problems, writes } = currencyPlan(markets, policy.candidates);
    if (problems.length) {
      return yield* fail(`Operator currency review required: ${problems.join(', ')}`);
    }
    if (!writes.length) {
      for (const { channelId, commerceMarketId, currency } of markets) {
        const decision = yield* composeCurrentPurchaseCurrencyPolicy(
          policy,
          {
            channelId,
            marketId: commerceMarketId,
            sellingLegalEntityId,
            storefrontId,
            tenantId: akrosCopyDestination.tenantId,
          },
          at,
        );
        if (decision.defaultCurrency !== currency) {
          return yield* fail('Unexpected resolved currency');
        }
      }
    }
    return { at, generation, writes };
  });
const modes = ['apply', 'dry-run', 'verify'] as const;
type Mode = (typeof modes)[number];
export const reconcileCurrency = <E, R>(
  client: Pick<SeedClient, 'call'>,
  mode: Mode,
  markets: Effect.Success<ReturnType<typeof discover>>,
  run: (payload: PurchaseCurrencyPolicyAdministrationPayload, idempotencyKey: string) => Effect.Effect<unknown, E, R>,
) =>
  Effect.gen(function* reconcile() {
    let plan = yield* observe(client, markets);
    yield* Console.log({ generation: plan.generation, mode, writes: plan.writes });
    if (mode === 'dry-run') {
      return yield* Effect.void;
    }
    if (mode === 'verify' && plan.writes.length) {
      return yield* fail('Incomplete AKROS purchase currency policy');
    }
    while (plan.writes.length) {
      const [write] = plan.writes;
      const expectedGeneration = plan.generation;
      const revisionId = demoId('purchase-currency', copyDigest([expectedGeneration, write]));
      const idempotencyKey = `akros-currency:${revisionId}`;
      const payload = yield* Schema.decodeUnknownEffect(PurchaseCurrencyPolicyAdministrationPayloadSchema)({
        _tag: 'CREATE_REVISION',
        expectedGeneration,
        revision: {
          ...write,
          effectiveFrom: plan.at,
          effectiveTo: null,
          field: 'PURCHASE_CURRENCY',
          idempotencyKey,
          lifecycle: 'ACTIVE',
          reason: 'Provision AKROS storefront from configured market currency',
          revisionId,
        },
      });
      yield* run(payload, idempotencyKey).pipe(
        Effect.tapError(() =>
          observe(client, markets).pipe(
            Effect.tap(({ generation, writes }) => Console.error({ generation, remaining: writes.length })),
            Effect.ignore,
          ),
        ),
      );
      if (copyDigest(yield* discover(client)) !== copyDigest(markets)) {
        return yield* fail('Market configuration changed');
      }
      const current = yield* observe(client, markets);
      if (current.generation !== expectedGeneration + 1 || current.writes.length !== plan.writes.length - 1) {
        return yield* fail('Concurrent or incomplete currency update');
      }
      plan = current;
    }
    return yield* Effect.void;
  });
const stableOrigin = 'https://ontos-stage.web-revolution.cz';
const CustomerActions = Context.Service<typeof ActionRuntime.Service>('Akros/CustomerActions');
const operatorLive = Layer.unwrap(
  Effect.gen(function* configureOperator() {
    const password = yield* Config.Redacted('ONTOS_AKROS_DESTINATION_PASSWORD');
    const config = ConfigProvider.orElse(
      ConfigProvider.fromUnknown({
        ONTOS_AGENT_SETUP_EMAIL: akrosPlaygroundAccounts.admin,
        ONTOS_AGENT_SETUP_PASSWORD: Redacted.value(password),
      }),
      yield* ConfigProvider.ConfigProvider,
    );
    const ownerRuntime = Layer.unwrap(
      Effect.gen(function* bindOwner() {
        const { snapshot } = yield* loadCheckedActiveApplicationComposition(yield* ActiveApplicationCompositionService);
        const owner = snapshot.composition.modules.find((m) => m.moduleId === 'commerce.customer-context');
        if (!owner) {
          return yield* fail('Customer Context is not deployed');
        }
        const pricing = snapshot.composition.modules.find((m) => m.moduleId === 'commerce.pricing');
        if (!pricing) {
          return yield* fail('Pricing is not deployed');
        }
        const customer = Layer.effect(CustomerActions, ActionRuntime).pipe(
          Layer.provide(makeActionRuntimeLive(owner.deployment, commerceCustomerContextRegistration)),
        );
        return Layer.mergeAll(
          customer,
          makeReadRuntimeLive(pricing.deployment, pricingRegistration),
          makeActionRuntimeLive(pricing.deployment, pricingRegistration),
        ).pipe(Layer.provide(ActionRepositoryLive));
      }),
    );
    return ownerRuntime.pipe(
      Layer.provideMerge(AgentProfileOperatorLive),
      Layer.provideMerge(NodeCrypto.layer),
      Layer.provide(ProcessDatabasePoolsLive),
      Layer.provideMerge(ConfigProvider.layer(config)),
    );
  }),
);
const provisionCurrency = (mode: Mode) =>
  Effect.gen(function* authenticated() {
    const shellUrl = (yield* AuthConfig).baseUrl;
    if (shellUrl !== stableOrigin || (yield* Config.String('ULTRAMODERN_DEPLOYMENT_ENVIRONMENT')) !== 'stage') {
      return yield* fail('STABLE origin mismatch');
    }
    const operator = yield* Effect.acquireRelease(authenticateAgentProfileOperator, (session) =>
      session.close.pipe(Effect.ignore),
    );
    if (operator.principal.tenantId !== akrosCopyDestination.tenantId || operator.principal.authMethod !== 'session') {
      return yield* fail('Requires an AKROS playground operator');
    }

    const { snapshot } = yield* loadCheckedActiveApplicationComposition(yield* ActiveApplicationCompositionService);
    const companyClient = () =>
      Effect.gen(function* companySession() {
        const principal = yield* selectAgentOperatorCompany(operator, sellingLegalEntityId);
        yield* requireAgentSetupAuthority(principal, administerPurchaseCurrencyPolicyAction.descriptor.actionKey);
        const cookie = operator.requestHeaders.get('cookie');
        if (cookie === null || cookie.length === 0) {
          return yield* fail('Missing AKROS session');
        }
        const client = ownerClientForSession(
          { ...akrosCopyDestination, shellUrl },
          shellUrl,
          cookie,
          snapshot.composition.revision,
        );
        return { client, principal };
      });
    const { client: initial, principal: selected } = yield* companyClient();
    const markets = yield* discover(initial);
    yield* observe(initial, markets);
    const auth = yield* AuthenticationService;
    const switched = yield* auth.switchToTenantContext(operator.requestHeaders);
    yield* retainAgentOperatorSessionCookies(operator.requestHeaders, switched.setCookieHeaders);
    const tenant = yield* auth.resolveShellContext(operator.requestHeaders);
    yield* retainAgentOperatorSessionCookies(operator.requestHeaders, tenant.setCookieHeaders);
    const cookie = operator.requestHeaders.get('cookie');
    if (
      cookie === null ||
      cookie.length === 0 ||
      tenant.state !== 'tenant_authenticated' ||
      tenant.principal.tenantId !== akrosCopyDestination.tenantId ||
      tenant.principal.principalId !== selected.principalId ||
      tenant.principal.authBindingId !== selected.authBindingId ||
      tenant.principal.legalEntityId !== undefined
    ) {
      return yield* fail('Expected AKROS tenant-only session');
    }
    yield* ensureAkrosPricingSupport({
      activeMarketIds: markets.map((m) => m.commerceMarketId),
      mode,
      operator: { principal: tenant.principal, requestHeaders: operator.requestHeaders },
      settings: markets.map((m) => ({ currency: m.currency, marketId: m.commerceMarketId })),
    });
    const { client, principal } = yield* companyClient();
    const runtime = yield* CustomerActions;
    if (copyDigest(yield* discover(client)) !== copyDigest(markets)) {
      return yield* fail('Market configuration changed');
    }
    yield* reconcileCurrency(client, mode, markets, (payload, idempotencyKey) =>
      runtime.runAction({
        payload,
        principal,
        registration: administerPurchaseCurrencyPolicyAction,
        successContract: 'result',
        transport: { correlationId: randomUUID(), idempotencyKey },
      }),
    );
    return yield* Console.log(`AKROS_MARKETS=${canonicalCopyJson(markets)}`);
  }).pipe(Effect.scoped);
if (import.meta.main) {
  const command = Command.make(
    'seed-akros-purchase-currency',
    { mode: Flag.Literals('mode', modes).pipe(Flag.withDefault('dry-run')) },
    ({ mode }) => provisionCurrency(mode),
  ).pipe(Command.provide(operatorLive));
  const result = await Effect.runPromiseExit(
    Command.run(command, { version: '1.0.0' }).pipe(
      Effect.tapError(() => Console.error('AKROS currency provisioning failed; credentials withheld')),
      Effect.provide(FetchHttpClient.layer),
      Effect.provide(NodeServices.layer),
    ),
  );
  if (Exit.isFailure(result)) {
    process.exitCode = 1;
  }
}
