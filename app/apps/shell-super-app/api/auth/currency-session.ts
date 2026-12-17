import { ActionAuthority } from '@app/core-runtime/actions/runtime-wiring';
import { OperationalScopeResolver } from '@app/core-runtime/operations/context';
import { Effect, Option, Redacted, Schema } from 'effect';
import { currencyOrigin } from '../market-currency/relay.ts';
import type { AuthenticationServiceContract } from './service.ts';
import { AuthenticationService } from './service.ts';
import { requireCurrencyAuthority } from './currency-authority.ts';
import { issueGatewayContextAssertion } from './gateway-issuer.ts';

class CurrencySessionDenied extends Schema.TaggedError<CurrencySessionDenied>()('CurrencySessionDenied', {}) {}

const CurrencyAudienceSchema = Schema.Literals([
  'pricing',
  'commerce-customer-context',
  'merchandise',
  'commerce-market-catalog',
]);
type CurrencyAudience = typeof CurrencyAudienceSchema.Type;
const isCurrencyAudience = Schema.is(CurrencyAudienceSchema);
type SessionCheck =
  | ReturnType<AuthenticationServiceContract['readShellSession' | 'resolveTenantContext']>
  | ReturnType<typeof requireCurrencyAuthority>;
type Assertion = ReturnType<typeof issueGatewayContextAssertion>;
type SessionError = CurrencySessionDenied | Effect.Error<SessionCheck>;
type IssueError = SessionError | Effect.Error<Assertion>;
type SessionServices =
  | AuthenticationService
  | OperationalScopeResolver
  | ActionAuthority
  | Effect.Services<SessionCheck | Assertion>;
interface CurrencyScope {
  legalEntityId: string | undefined;
  tenantId: string;
}
export interface CurrencySession extends CurrencyScope {
  authBindingId: string;
  issue: (audience: CurrencyAudience) => Effect.Effect<Effect.Success<Assertion>, IssueError>;
  principalId: string;
}
export interface CurrencySaveAuthorization extends CurrencyScope {
  gateway: (audience: CurrencyAudience) => Effect.Effect<
    {
      credential: Redacted.Redacted;
      options: { baseUrl: string; compositionRevision: string };
    },
    IssueError
  >;
}
type OpenSession<A> = (headers: Headers, revision: string) => Effect.Effect<A, SessionError, SessionServices>;

// Server-only. No subject, permission, tenant or company is accepted from a request.
export const openCurrencySession: OpenSession<CurrencySession> = Effect.fn('Currency.openCurrencySession')(
  function* openCurrencySession(headers: Headers, compositionRevision: string) {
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
    const issue = Effect.fn('Currency.issue')(function* issue(audience: CurrencyAudience) {
      if (!isCurrencyAudience(audience)) {
        return yield* new CurrencySessionDenied();
      }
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
      authBindingId: pin.authBindingId,
      issue: (audience: CurrencyAudience) => issue(audience).pipe(Effect.provideContext(environment)),
      legalEntityId: pin.seller.legalEntityId,
      principalId: pin.seller.principalId,
      tenantId: pin.seller.tenantId,
    };
  },
);

export const authorizeCurrencySave: OpenSession<CurrencySaveAuthorization> = Effect.fn(
  'Currency.authorizeCurrencySave',
)(function* authorizeCurrencySave(headers: Headers, revision: string) {
  const session = yield* openCurrencySession(headers, revision);
  return {
    gateway: (audience: CurrencyAudience) =>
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
