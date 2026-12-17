import { ActionAuthority } from '@app/core-runtime/actions/runtime-wiring';
import { OperationalScopeResolver } from '@app/core-runtime/operations/context';
import { Effect, Option, Redacted, Schema } from 'effect';
import { currencyOrigin } from '../market-currency/relay.ts';
import { AuthenticationService } from './service.ts';
import { requireCurrencyAuthority } from './currency-authority.ts';
import { issueGatewayContextAssertion } from './gateway-issuer.ts';

class CurrencySessionDenied extends Schema.TaggedError<CurrencySessionDenied>()('CurrencySessionDenied', {}) {}

// Server-only. No subject, permission, tenant or company is accepted from a request.
export const openCurrencySession = Effect.fn('Currency.openCurrencySession')(function* openCurrencySession(
  headers: Headers,
  compositionRevision: string,
) {
  const authentication = yield* AuthenticationService;
  const resolver = yield* OperationalScopeResolver;
  const authority = yield* ActionAuthority;
  const request = new Headers(headers);
  const resolve = Effect.gen(function* resolveSession() {
    const seller = yield* authentication.readShellSession(request);
    if (seller.state !== 'authenticated' || Option.isNone(seller.savedPrincipal)) {
      return yield* new CurrencySessionDenied();
    }
    const pricing = yield* authentication.resolveTenantContext(request);
    if (pricing.state !== 'authenticated') {
      return yield* new CurrencySessionDenied();
    }
    return { pricing: pricing.principal, seller: seller.savedPrincipal.value };
  });
  const initial = yield* resolve;
  const pin = yield* requireCurrencyAuthority(resolver, authority, initial.seller, initial.pricing);
  const issue = Effect.fn('Currency.issue')(function* issue(
    audience: 'pricing' | 'commerce-customer-context' | 'merchandise' | 'commerce-market-catalog',
  ) {
    if (
      audience !== 'pricing' &&
      audience !== 'commerce-customer-context' &&
      audience !== 'merchandise' &&
      audience !== 'commerce-market-catalog'
    ) {
      return yield* new CurrencySessionDenied();
    }
    const current = yield* resolve;
    const verified = yield* requireCurrencyAuthority(resolver, authority, current.seller, current.pricing, pin.seller);
    return yield* issueGatewayContextAssertion({
      audience,
      compositionRevision,
      principal: audience === 'pricing' ? verified.pricing : verified.seller,
    });
  });
  const environment = yield* Effect.context<Effect.Services<ReturnType<typeof issue>>>();
  return {
    authBindingId: pin.authBindingId,
    issue: (audience: Parameters<typeof issue>[0]) => issue(audience).pipe(Effect.provideContext(environment)),
    legalEntityId: pin.seller.legalEntityId,
    principalId: pin.seller.principalId,
    tenantId: pin.seller.tenantId,
  };
});

export const authorizeCurrencySave = Effect.fn('Currency.authorizeCurrencySave')(function* authorizeCurrencySave(
  headers: Headers,
  revision: string,
) {
  const session = yield* openCurrencySession(headers, revision);
  return {
    gateway: (audience: Parameters<typeof session.issue>[0]) =>
      session.issue(audience).pipe(
        Effect.flatMap(({ apiBaseUrl, compositionRevision, token }) => {
          const mount = '/shell-super-app-api';
          if (compositionRevision !== revision || !apiBaseUrl.startsWith(`${mount}/module-api/${audience}/`)) {
            return Effect.fail(new CurrencySessionDenied());
          }
          return Effect.succeed({
            credential: Redacted.make(`Bearer ${token}`),
            options: { baseUrl: currencyOrigin + apiBaseUrl.slice(mount.length), compositionRevision },
          });
        }),
      ),
    legalEntityId: session.legalEntityId,
    tenantId: session.tenantId,
  };
});
