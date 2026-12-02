import { PrincipalBindingMissingError, PrincipalResolver } from '@app/core-runtime';
import {
  ActiveApplicationCompositionService,
  makeActiveApplicationCompositionService,
} from '@app/core-runtime/modules/active-application-composition';
import { makeModuleContractFixture } from '@app/core-runtime/testing/module-contract';
import { Effect, Layer, Option, Schema } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { expect, it } from 'effect-rstest';

import { GatewayIssuer } from '../../api/auth/gateway-issuer.ts';
import {
  StorefrontClientUnavailable,
  storefrontClientAdmissionOf,
} from '../../api/auth/storefront-client/admission.ts';
import type { StorefrontClientPorts } from '../../api/auth/storefront-client/admission.ts';
import { readRegistryBinding } from '../../api/auth/storefront-client/registry-binding.ts';
import {
  StorefrontRegistryReleaseRefused,
  forwardStorefrontRegistryRelease,
  resolveStorefrontRegistryReleaseBase,
} from '../../api/auth/storefront-client/registry-release-transport.ts';
import {
  ShellInstalledModuleCatalog,
  makeInstalledModuleCatalogLoader,
} from '../../api/modules/installed-module-catalog.ts';
import { makeCompositionSnapshot } from '../fixtures/application-composition.ts';
import { makePrincipalResolverDouble } from '../support/identity-service-doubles.ts';

const tenantId = '50000000-0000-4000-8000-000000000001';
const principalId = '40000000-0000-4000-8000-000000000001';
const otherPrincipalId = '40000000-0000-4000-8000-000000000002';
const legalEntityId = '30000000-0000-4000-8000-000000000001';
const authBindingId = '10000000-0000-4000-8000-000000000001';
const applicationId = '20000000-0000-4000-8000-000000000001';
const releaseBase = '/shell-super-app-api/module-api/storefront-registry/build-1/storefront-registry-api';

interface Observed {
  readonly assertionPrincipals: unknown[];
  readonly requests: {
    readonly authorization: string;
    readonly body: string;
    readonly correlation: string;
    readonly url: string;
  }[];
}

const registrySnapshot = makeCompositionSnapshot([
  makeModuleContractFixture({ appId: 'storefront-registry', moduleId: 'commerce.storefront-registry' }),
]);

/** One Registry Read as the Shell issues it: its issuer, its credential lookup and the owner release behind a fetch. */
const registryRead = (
  answer: (observed: Observed) => Response,
  options: { readonly keys?: 'none' | 'unavailable' } = {},
) => {
  const observed: Observed = { assertionPrincipals: [], requests: [] };
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    observed.requests.push({
      authorization: request.headers.get('authorization') ?? '',
      body: await request.text(),
      correlation: request.headers.get('x-correlation-id') ?? '',
      url: request.url,
    });
    return answer(observed);
  };
  const services = Effect.gen(function* services() {
    const snapshot = yield* registrySnapshot;
    const catalog = yield* makeInstalledModuleCatalogLoader(Effect.succeed(snapshot));
    return Layer.mergeAll(
      Layer.succeed(
        PrincipalResolver,
        makePrincipalResolverDouble({
          resolveServicePrincipalApiKeys: () =>
            options.keys === 'none'
              ? Effect.fail(new PrincipalBindingMissingError({}))
              : Effect.succeed([{ authBindingId, providerKeyId: 'key-a' }]),
        }),
      ),
      Layer.succeed(ShellInstalledModuleCatalog, { load: Effect.succeed(catalog) }),
      Layer.succeed(GatewayIssuer, {
        issue: (input) => {
          observed.assertionPrincipals.push({ audience: input.audience, principal: input.principal });
          return Effect.succeed({
            apiBaseUrl: releaseBase,
            compositionRevision: input.compositionRevision,
            expiresAt: 1_800_000_300,
            token: 'signed-assertion',
          });
        },
      }),
      Layer.succeed(FetchHttpClient.Fetch, fetch),
    );
  });
  return {
    observed,
    run: services.pipe(
      Effect.flatMap((layer) => readRegistryBinding({ principalId, tenantId }).pipe(Effect.provide(layer))),
    ),
  };
};

const json = (body: Schema.Json) => Response.json(body);

it.effect('asks Registry as the client Principal for its own binding and returns what Registry recorded', () =>
  Effect.gen(function* readsOwnBinding() {
    const { observed, run } = registryRead(() =>
      json({
        outcome: 'BOUND',
        revision: 2,
        sellingLegalEntityIds: [legalEntityId],
        storefrontAppId: 'storefront-a',
        storefrontApplicationId: applicationId,
      }),
    );
    expect(yield* run).toEqual(
      Option.some({ sellingLegalEntityIds: [legalEntityId], storefrontAppId: 'storefront-a' }),
    );
    expect(observed.assertionPrincipals).toEqual([
      {
        audience: 'storefront-registry',
        principal: {
          authBindingId,
          authContextRef: 'better-auth-api-key:key-a',
          authenticationNamespaceId: 'ontos.staff.better-auth.v1',
          authMethod: 'api_key',
          principalId,
          tenantId,
        },
      },
    ]);
    expect(observed.requests).toHaveLength(1);
    expect(observed.requests[0]?.authorization).toBe('Bearer signed-assertion');
    // Neither Tenant nor Principal travels in the request: both are the assertion's.
    expect(observed.requests[0]?.body).toBe('{}');
    expect(observed.requests[0]?.correlation).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u,
    );
  }),
);

it.effect('treats an unbound client, a refused workload and a Principal without a credential as not bound', () =>
  Effect.gen(function* notBound() {
    expect(yield* registryRead(() => json({ outcome: 'NOT_BOUND' })).run).toEqual(Option.none());
    const forbidden = registryRead(() =>
      Response.json(
        {
          _tag: 'ResolveStorefrontClientBindingForbiddenProblem',
          detail: 'The Principal holds no binding lookup workload',
          status: 403,
          title: 'Forbidden',
          type: 'about:blank',
        },
        { headers: { 'content-type': 'application/problem+json' }, status: 403 },
      ),
    );
    expect(yield* forbidden.run).toEqual(Option.none());
    const withoutKey = registryRead(() => json({ outcome: 'NOT_BOUND' }), { keys: 'none' });
    expect(yield* withoutKey.run).toEqual(Option.none());
    expect(withoutKey.observed.requests).toEqual([]);
  }),
);

it.effect('never turns an owner outage into a refusal', () =>
  Effect.gen(function* outage() {
    const unavailable = yield* registryRead(() => json({ outcome: 'UNAVAILABLE', retryable: true })).run.pipe(
      Effect.flip,
    );
    expect(Schema.is(StorefrontClientUnavailable)(unavailable)).toBe(true);
    const failing = yield* registryRead(() => new Response('down', { status: 502 })).run.pipe(Effect.flip);
    expect(Schema.is(StorefrontClientUnavailable)(failing)).toBe(true);
  }),
);

it.effect('reaches only the Registry release and its one binding Read', () =>
  Effect.gen(function* relayIsExact() {
    const base = yield* resolveStorefrontRegistryReleaseBase(releaseBase);
    expect(base.pathname).toBe('/module-api/storefront-registry/build-1/storefront-registry-api');
    for (const path of [
      '/shell-super-app-api/module-api/pricing/build-1/pricing-api',
      '/shell-super-app-api/module-api/storefront-registry/build-1/storefront-registry-api/extra',
      '/module-api/storefront-registry/build-1/storefront-registry-api',
    ]) {
      expect(
        Schema.is(StorefrontRegistryReleaseRefused)(yield* Effect.flip(resolveStorefrontRegistryReleaseBase(path))),
      ).toBe(true);
    }
    const snapshot = yield* makeCompositionSnapshot([
      makeModuleContractFixture({ appId: 'storefront-registry', moduleId: 'commerce.storefront-registry' }),
    ]);
    const authority = makeActiveApplicationCompositionService(Effect.succeed(snapshot));
    for (const url of [
      `${base.origin}${base.pathname}/reads/current-storefront-application`,
      `${base.origin}${base.pathname}/reads/resolve-storefront-client-binding?x=1`,
      'https://elsewhere.invalid/module-api/storefront-registry/build-1/storefront-registry-api/reads/resolve-storefront-client-binding',
    ]) {
      const refused = yield* Effect.flip(
        forwardStorefrontRegistryRelease(url, { method: 'POST' }).pipe(
          Effect.provideService(ActiveApplicationCompositionService, authority),
        ),
      );
      expect(Schema.is(StorefrontRegistryReleaseRefused)(refused)).toBe(true);
    }
  }),
);

const ports = (bound: Readonly<Record<string, string>>): StorefrontClientPorts => ({
  binding: ({ principalId: asked }) =>
    asked === 'unreadable'
      ? Effect.fail(new StorefrontClientUnavailable({}))
      : Effect.succeed(
          Option.fromNullishOr(bound[asked]).pipe(
            Option.map((storefrontAppId) => ({ sellingLegalEntityIds: [legalEntityId], storefrontAppId })),
          ),
        ),
  companyActive: () => Effect.succeed(true),
  credential: () => Effect.die('No credential is rechecked here'),
  edgeModuleReadable: () => Effect.succeed(true),
  workload: () => Effect.succeed({ active: true, held: true }),
});

it.effect('finds the client of a Storefront among the candidates by what Registry says of each', () =>
  Effect.gen(function* findsClient() {
    const admission = storefrontClientAdmissionOf(
      ports({ [otherPrincipalId]: 'storefront-b', [principalId]: 'storefront-a' }),
    );
    const find = (storefrontAppId: string, candidates: readonly string[]) =>
      admission.clientOfStorefront({ candidates, storefrontAppId, tenantId });
    expect(yield* find('storefront-a', [otherPrincipalId, principalId])).toEqual(Option.some(principalId));
    expect(yield* find('storefront-a', [otherPrincipalId])).toEqual(Option.none());
    expect(yield* find('storefront-c', [otherPrincipalId, principalId])).toEqual(Option.none());
    expect(yield* find('storefront-a', [])).toEqual(Option.none());
    const outage = yield* find('storefront-a', ['unreadable']).pipe(Effect.flip);
    expect(Schema.is(StorefrontClientUnavailable)(outage)).toBe(true);
  }),
);

it.effect('stops at the first match, and fails on an unreadable candidate only when nothing matched', () =>
  Effect.gen(function* stopsEarly() {
    const asked: string[] = [];
    const base = ports({ [principalId]: 'storefront-a' });
    const admission = storefrontClientAdmissionOf({
      ...base,
      binding: (identity) => {
        asked.push(identity.principalId);
        return base.binding(identity);
      },
    });
    const find = (candidates: readonly string[]) =>
      admission.clientOfStorefront({ candidates, storefrontAppId: 'storefront-a', tenantId });
    expect(yield* find(['unreadable', principalId, otherPrincipalId])).toEqual(Option.some(principalId));
    expect(asked).toEqual(['unreadable', principalId]);
    expect(yield* find([otherPrincipalId])).toEqual(Option.none());
    const outage = yield* find([otherPrincipalId, 'unreadable']).pipe(Effect.flip);
    expect(Schema.is(StorefrontClientUnavailable)(outage)).toBe(true);
  }),
);
