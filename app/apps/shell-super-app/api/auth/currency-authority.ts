import type { OperationalScope, TrustedPrincipalContext } from '@app/core-runtime';
import type { ActionAuthority } from '@app/core-runtime/actions/runtime-wiring';
import type { OperationalScopeResolver } from '@app/core-runtime/operations/context';
import { Effect } from 'effect';

export const currencyActions = Object.freeze({
  pricing: 'commerce.pricing.set-supported-currencies',
  seller: 'commerce.customer-context.administer-purchase-currency-policy',
} as const);
const denied = () => Effect.fail(new Error('Direct currency authority unavailable'));

// A binding identifies a login method, not a session. Never send the Better Auth reference to a client.
const matches = (pin: TrustedPrincipalContext, current: TrustedPrincipalContext, company?: string) =>
  current.authMethod === 'session' &&
  current.impersonatedByPrincipalId === undefined &&
  current.authContextRef === pin.authContextRef &&
  current.authBindingId === pin.authBindingId &&
  current.principalId === pin.principalId &&
  current.tenantId === pin.tenantId &&
  current.legalEntityId === company;

export const requireCurrencyAuthority = (
  resolver: (typeof OperationalScopeResolver)['Service'],
  authority: Pick<(typeof ActionAuthority)['Service'], 'checkActionAuthorities'>,
  seller: TrustedPrincipalContext,
  pricing: TrustedPrincipalContext,
  pin: TrustedPrincipalContext = seller,
) =>
  Effect.gen(function* () {
    if (
      !pin.legalEntityId ||
      !pin.tenantId ||
      !pin.principalId ||
      !pin.authBindingId ||
      !pin.authContextRef ||
      !matches(pin, seller, pin.legalEntityId) ||
      !matches(pin, pricing)
    )
      return yield* denied();
    const company = yield* resolver.resolve({
      principal: seller,
      legalEntityScope: 'required',
      correlationId: globalThis.crypto.randomUUID(),
    });
    const tenant = yield* resolver.resolve({
      principal: pricing,
      legalEntityScope: 'forbidden',
      correlationId: globalThis.crypto.randomUUID(),
    });
    if (!matches(pin, company, pin.legalEntityId) || !matches(pin, tenant)) return yield* denied();
    const check = (scope: OperationalScope, actionKey: string) =>
      Effect.gen(function* () {
        const rows = yield* authority.checkActionAuthorities({ scope, actionKeys: [actionKey] });
        if (rows.length !== 1 || rows[0]?.actionKey !== actionKey || rows[0].execute !== 'allowed')
          return yield* denied();
      });
    yield* check(company, currencyActions.seller);
    yield* check(tenant, currencyActions.pricing);
    return { seller, pricing, authBindingId: pin.authBindingId };
  });
