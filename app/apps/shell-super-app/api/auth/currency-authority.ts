import type { OperationalScope, TrustedPrincipalContext } from '@app/core-runtime';
import type { ActionAuthority } from '@app/core-runtime/actions/runtime-wiring';
import { SecureRandom } from 'effect/crypto';
import type { OperationalScopeResolver } from '@app/core-runtime/operations/context';
import { Effect, Schema } from 'effect';

class CurrencyAuthorityDenied extends Schema.TaggedError<CurrencyAuthorityDenied>()('CurrencyAuthorityDenied', {}) {}

export const currencyActions = Object.freeze({
  pricing: 'commerce.pricing.set-supported-currencies',
  seller: 'commerce.customer-context.administer-purchase-currency-policy',
} as const);
const hasIdentity = Schema.is(Schema.NonEmptyString);
const denied = () => Effect.fail(new CurrencyAuthorityDenied());

// A binding identifies a login method, not a session. Never send the Better Auth reference to a client.
const matches = (pin: TrustedPrincipalContext, current: TrustedPrincipalContext, company?: string) =>
  current.authMethod === 'session' &&
  current.impersonatedByPrincipalId === undefined &&
  current.authContextRef === pin.authContextRef &&
  current.authBindingId === pin.authBindingId &&
  current.principalId === pin.principalId &&
  current.tenantId === pin.tenantId &&
  current.legalEntityId === company;

export const requireCurrencyAuthority = Effect.fn('Currency.requireCurrencyAuthority')(
  function* requireCurrencyAuthority(
    resolver: Pick<(typeof OperationalScopeResolver)['Service'], 'resolve'>,
    authority: Pick<(typeof ActionAuthority)['Service'], 'checkActionAuthorities'>,
    seller: TrustedPrincipalContext,
    pricing: TrustedPrincipalContext,
    pin: TrustedPrincipalContext = seller,
  ) {
    if (
      !hasIdentity(pin.legalEntityId) ||
      !hasIdentity(pin.tenantId) ||
      !hasIdentity(pin.principalId) ||
      !hasIdentity(pin.authBindingId) ||
      !hasIdentity(pin.authContextRef) ||
      !matches(pin, seller, pin.legalEntityId) ||
      !matches(pin, pricing)
    ) {
      return yield* denied();
    }
    const correlationId = Effect.sync(() => SecureRandom.uuidV4Unsafe());
    const company = yield* resolver.resolve({
      correlationId: yield* correlationId,
      legalEntityScope: 'required',
      principal: seller,
    });
    if (!matches(pin, company, pin.legalEntityId)) {
      return yield* denied();
    }
    const tenant = yield* resolver.resolve({
      correlationId: yield* correlationId,
      legalEntityScope: 'forbidden',
      principal: pricing,
    });
    if (!matches(pin, tenant)) {
      return yield* denied();
    }
    const check = Effect.fn('Currency.check')(function* check(scope: OperationalScope, actionKey: string) {
      const rows = yield* authority.checkActionAuthorities({ actionKeys: [actionKey], scope });
      if (rows.length !== 1 || rows[0]?.actionKey !== actionKey || rows[0].execute !== 'allowed') {
        return yield* denied();
      }
      return scope;
    });
    yield* check(company, currencyActions.seller);
    yield* check(tenant, currencyActions.pricing);
    return { authBindingId: pin.authBindingId, pricing, seller };
  },
);
