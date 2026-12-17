import { ActionAuthority } from '@app/core-runtime/actions/runtime-wiring';
import { OperationalScopeResolver } from '@app/core-runtime/operations/context';
import { Effect, Option, Redacted } from 'effect';
import { currencyOrigin } from '../market-currency/relay.ts';
import { AuthenticationService } from './service.ts';
import { requireCurrencyAuthority } from './currency-authority.ts';
import { issueGatewayContextAssertion } from './gateway-issuer.ts';

// Server-only. No subject, permission, tenant or company is accepted from a request.
export const openCurrencySession = (headers: Headers, compositionRevision: string) =>
  Effect.gen(function* () {
    const authentication = yield* AuthenticationService;
    const resolver = yield* OperationalScopeResolver;
    const authority = yield* ActionAuthority;
    const request = new Headers(headers);
    const resolve = Effect.gen(function* () {
      const seller = yield* authentication.readShellSession(request);
      const pricing = yield* authentication.resolveTenantContext(request);
      if (seller.state !== 'authenticated' || Option.isNone(seller.savedPrincipal) || pricing.state !== 'authenticated')
        return yield* Effect.fail(new Error('Selected seller session required'));
      return { seller: seller.savedPrincipal.value, pricing: pricing.principal };
    });
    const initial = yield* resolve;
    const pin = yield* requireCurrencyAuthority(resolver, authority, initial.seller, initial.pricing);
    const issue = (audience: 'pricing' | 'commerce-customer-context' | 'merchandise' | 'commerce-market-catalog') =>
      Effect.gen(function* () {
        if (
          audience !== 'pricing' &&
          audience !== 'commerce-customer-context' &&
          audience !== 'merchandise' &&
          audience !== 'commerce-market-catalog'
        )
          return yield* Effect.fail(new Error('Invalid currency audience'));
        const current = yield* resolve;
        const verified = yield* requireCurrencyAuthority(
          resolver,
          authority,
          current.seller,
          current.pricing,
          pin.seller,
        );
        return yield* issueGatewayContextAssertion({
          audience,
          compositionRevision,
          principal: audience === 'pricing' ? verified.pricing : verified.seller,
        });
      });
    const environment = yield* Effect.context<Effect.Services<ReturnType<typeof issue>>>();
    return {
      principalId: pin.seller.principalId,
      authBindingId: pin.authBindingId,
      tenantId: pin.seller.tenantId,
      legalEntityId: pin.seller.legalEntityId,
      issue: (audience: Parameters<typeof issue>[0]) => issue(audience).pipe(Effect.provideContext(environment)),
    };
  });

export const makeCurrencySavePreflight = (headers: Headers, revision: string) =>
  Effect.gen(function* () {
    const session = yield* openCurrencySession(headers, revision);
    return {
      tenantId: session.tenantId,
      legalEntityId: session.legalEntityId,
      gateway: (audience: Parameters<typeof session.issue>[0]) =>
        session.issue(audience).pipe(
          Effect.flatMap(({ token, apiBaseUrl, compositionRevision }) => {
            const mount = '/shell-super-app-api';
            if (compositionRevision !== revision || !apiBaseUrl.startsWith(`${mount}/module-api/${audience}/`))
              return Effect.fail(new Error('Unexpected currency owner release'));
            return Effect.succeed({
              credential: Redacted.make(`Bearer ${token}`),
              options: { baseUrl: currencyOrigin + apiBaseUrl.slice(mount.length), compositionRevision },
            });
          }),
        ),
    };
  });
