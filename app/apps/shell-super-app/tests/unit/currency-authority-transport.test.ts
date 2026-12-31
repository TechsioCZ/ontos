// @rstest-environment node
// The market-currency routes over the real gate (`authorizeCurrencySave`), with only the session, scope and
// permission owners doubled: the page's question and the save must answer one person the same way.
import { currencyTarget } from '@app/commerce-market-catalog/currency-target';
import { AccessDecisionGate, makeTestAccessDecision } from '@app/core-runtime/access/enforcement';
import { ActionAuthority } from '@app/core-runtime/actions/runtime-wiring';
import { OperationalScopeResolver } from '@app/core-runtime/operations/context';
import type { TrustedPrincipalContext } from '@app/core-runtime';
import { makeActiveApplicationCompositionLayer } from '@app/core-runtime/modules/active-application-composition';
import { ConfigProvider, Context, Effect, Layer, Option } from 'effect';
import { HttpRouter, HttpServer } from 'effect/http';
import { describe, expect, it } from 'effect-rstest';
import { CurrencyTransportLive } from '../../api/market-currency/transport.ts';
import { AuthenticationService } from '../../api/auth/service.ts';
import { GatewayIssuer } from '../../api/auth/gateway-issuer.ts';
import {
  makeInstalledModuleCatalogLoader,
  ShellInstalledModuleCatalog,
} from '../../api/modules/installed-module-catalog.ts';
import { makeCompositionSnapshot } from '../fixtures/application-composition.ts';

const shell = 'https://shell.test';
const operator: TrustedPrincipalContext = {
  authBindingId: '73000000-0000-4000-8000-000000000001',
  authContextRef: 'session:currency-authority-test',
  authMethod: 'session',
  principalId: '72000000-0000-4000-8000-000000000001',
  tenantId: currencyTarget.tenantId,
};

interface Scenario {
  /** The company the session saved; the AKROS company unless a test says otherwise. */
  readonly company?: string;
  /** The scope whose currency action the permission owner refuses. */
  readonly refuse?: 'company' | 'tenant';
  readonly signedIn?: boolean;
}

const unexpected = () => Effect.die('Unexpected authentication operation in the currency gate');
const serve = Effect.fn('CurrencyAuthorityTest.serve')(function* serve(scenario: Scenario = {}) {
  const snapshot = yield* makeCompositionSnapshot([]);
  const checks: string[] = [];
  const observed = { checks, sessions: 0 };
  const seller = { ...operator, legalEntityId: scenario.company ?? currencyTarget.legalEntityId };
  const services = Layer.mergeAll(
    Layer.succeed(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown({ BETTER_AUTH_URL: shell })),
    Layer.succeed(ShellInstalledModuleCatalog, { load: makeInstalledModuleCatalogLoader(Effect.succeed(snapshot)) }),
    Layer.succeed(AccessDecisionGate, makeTestAccessDecision()),
    makeActiveApplicationCompositionLayer(Effect.succeed(snapshot)),
    Layer.succeed(GatewayIssuer, {
      issue: () => Effect.die('The currency gate issues no owner assertion'),
      issueDocument: () => Effect.die('The currency gate issues no document assertion'),
      issueSymmy: () => Effect.die('The currency gate issues no Symmy assertion'),
      now: () => Effect.die('The currency gate asks no issuer clock'),
    }),
    Layer.succeed(AuthenticationService, {
      availableTenants: unexpected,
      createFixtureUser: unexpected,
      currentSession: unexpected,
      readShellSession: () =>
        Effect.sync(() => {
          observed.sessions += 1;
          return scenario.signedIn === false
            ? { setCookieHeaders: [], state: 'anonymous' as const }
            : {
                complete: Effect.die('The currency gate never completes the company selection'),
                savedPrincipal: Option.some(seller),
                setCookieHeaders: [],
                state: 'authenticated' as const,
              };
        }),
      resolveDocumentContext: unexpected,
      resolveShellContext: unexpected,
      resolveTenantContext: () =>
        Effect.succeed(
          scenario.signedIn === false
            ? { setCookieHeaders: [], state: 'anonymous' as const }
            : {
                identity: {
                  displayName: 'Currency operator',
                  email: 'operator@example.test',
                  principalId: operator.principalId,
                  tenantId: operator.tenantId,
                },
                principal: operator,
                setCookieHeaders: [],
                state: 'authenticated' as const,
              },
        ),
      signIn: unexpected,
      signOut: unexpected,
      switchLegalEntity: unexpected,
      switchTenant: unexpected,
      switchToTenantContext: unexpected,
    }),
    Layer.succeed(OperationalScopeResolver, {
      resolve: ({ correlationId, principal }) => Effect.succeed({ ...principal, correlationId }),
    }),
    Layer.succeed(ActionAuthority, {
      checkActionAuthorities: ({ actionKeys, scope }) =>
        Effect.sync(() => {
          const kind = scope.legalEntityId === undefined ? 'tenant' : 'company';
          observed.checks.push(...actionKeys.map((key) => `${kind} ${key}`));
          return actionKeys.map((actionKey) => ({
            actionKey,
            execute: scenario.refuse === kind ? ('denied' as const) : ('allowed' as const),
            propose: 'denied' as const,
          }));
        }),
      checkActionProposalPermission: () => Effect.die('The currency gate never asks for a proposal'),
    }),
  );
  const server = yield* Effect.acquireRelease(
    Effect.sync(() =>
      HttpRouter.toWebHandler(
        CurrencyTransportLive.pipe(Layer.provideMerge(services), Layer.provide(HttpServer.layerServices)),
        { disableLogger: true },
      ),
    ),
    (handler) => Effect.promise(() => handler.dispose()),
  );
  const post = (path: string, headers: Record<string, string>, body?: string) =>
    Effect.promise(() =>
      server.handler(new Request(`${shell}${path}`, { body: body ?? null, headers, method: 'POST' }), Context.empty()),
    );
  return { observed, post };
});

const browser = { cookie: 'ontos-session=staff', host: 'shell.test', origin: shell };
const authority = '/market-currency/authority';

describe('market currency authority', () => {
  it.live('answers 204 with no body to a session the save would accept, after the same two checks', () =>
    Effect.gen(function* allowed() {
      const { observed, post } = yield* serve();
      const response = yield* post(authority, browser);
      expect(response.status).toBe(204);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(yield* Effect.promise(() => response.text())).toBe('');
      expect(observed.checks).toEqual([
        'company commerce.customer-context.administer-purchase-currency-policy',
        'tenant commerce.pricing.set-supported-currencies',
      ]);
    }),
  );

  it.live('refuses a session missing either action, or signed in to another company', () =>
    Effect.gen(function* refused() {
      for (const scenario of [
        { refuse: 'company' },
        { refuse: 'tenant' },
        { company: '71000000-0000-4000-8000-000000000024' },
      ] as const) {
        const { post } = yield* serve(scenario);
        const response = yield* post(authority, browser);
        expect(response.status).toBe(403);
        expect(yield* Effect.promise(() => response.text())).toBe('');
      }
    }),
  );

  it.live('refuses an anonymous request, with or without a cookie', () =>
    Effect.gen(function* anonymous() {
      const withoutCookie = yield* serve();
      expect((yield* withoutCookie.post(authority, { host: browser.host, origin: shell })).status).toBe(403);
      expect(withoutCookie.observed.sessions).toBe(0);
      const signedOut = yield* serve({ signedIn: false });
      expect((yield* signedOut.post(authority, browser)).status).toBe(403);
    }),
  );

  it.live('refuses a cross-origin request before reading the session', () =>
    Effect.gen(function* crossOrigin() {
      const { observed, post } = yield* serve();
      expect((yield* post(authority, { ...browser, origin: 'https://attacker.test' })).status).toBe(403);
      expect((yield* post(authority, { cookie: browser.cookie, 'sec-fetch-site': 'cross-site' })).status).toBe(403);
      expect(observed.sessions).toBe(0);
    }),
  );

  it.live('the save keeps enforcing the gate on its own', () =>
    Effect.gen(function* saveRefused() {
      const { post } = yield* serve({ refuse: 'tenant' });
      const response = yield* post(
        '/market-currency/save',
        { ...browser, 'content-type': 'application/json' },
        JSON.stringify({ consent: 'extend-tenant-support-and-reconcile-seller' }),
      );
      expect(response.status).toBe(403);
    }),
  );
});
