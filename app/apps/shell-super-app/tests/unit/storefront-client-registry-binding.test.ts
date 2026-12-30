import { PrincipalBindingAmbiguousError, PrincipalBindingMissingError, PrincipalResolver } from '@app/core-runtime';
import {
  ActiveApplicationCompositionService,
  makeActiveApplicationCompositionService,
} from '@app/core-runtime/modules/active-application-composition';
import { makeModuleContractFixture } from '@app/core-runtime/testing/module-contract';
import { Context, Effect, Layer, Logger, Option, Schema } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { expect, it } from 'effect-rstest';

import { GatewayIssuer } from '../../api/auth/gateway-issuer.ts';
import {
  StorefrontClientUnavailable,
  storefrontClientAdmissionOf,
} from '../../api/auth/storefront-client/admission.ts';
import type { StorefrontClientPorts } from '../../api/auth/storefront-client/admission.ts';
import type { StorefrontClientBinding } from '../../api/auth/storefront-client/bindings.ts';
import { StorefrontRegistryBindingRefused } from '../../api/auth/storefront-client/registry-binding-refused.ts';
import { readRegistryBinding, registryBindingOf } from '../../api/auth/storefront-client/registry-binding.ts';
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

const keyLookup = (keys: 'ambiguous' | 'none' | 'unavailable' | undefined) => {
  if (keys === 'none') {
    return Effect.fail(new PrincipalBindingMissingError({}));
  }
  if (keys === 'ambiguous') {
    return Effect.fail(new PrincipalBindingAmbiguousError({}));
  }
  return Effect.succeed([{ authBindingId, providerKeyId: 'key-a' }]);
};

/** One Registry Read as the Shell issues it: its issuer, its credential lookup and the owner release behind a fetch. */
const registryRead = (
  answer: (observed: Observed) => Response,
  options: { readonly keys?: 'ambiguous' | 'none' | 'unavailable' } = {},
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
  const run = Effect.gen(function* readBinding() {
    const snapshot = yield* registrySnapshot;
    const catalog = yield* makeInstalledModuleCatalogLoader(Effect.succeed(snapshot));
    const services = (yield* Layer.build(
      Layer.mock(GatewayIssuer, {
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
    )).pipe(
      Context.add(
        PrincipalResolver,
        makePrincipalResolverDouble({
          resolveServicePrincipalApiKeys: () => keyLookup(options.keys),
        }),
      ),
      Context.add(ShellInstalledModuleCatalog, { load: Effect.succeed(catalog) }),
      Context.add(FetchHttpClient.Fetch, fetch),
    );
    return yield* readRegistryBinding({ principalId, tenantId }).pipe(Effect.provideContext(services));
  });
  return { observed, run };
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
      Option.some({
        sellingLegalEntityIds: [legalEntityId],
        storefrontAppId: 'storefront-a',
        storefrontApplicationId: applicationId,
      }),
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

const forbiddenAnswer = () =>
  Response.json(
    {
      _tag: 'ResolveStorefrontClientBindingForbiddenProblem',
      detail: 'The Principal holds no binding lookup workload',
      status: 403,
      title: 'Forbidden',
      type: 'about:blank',
    },
    { headers: { 'content-type': 'application/problem+json' }, status: 403 },
  );

it.effect('treats an unbound client and a Principal without a credential as not bound', () =>
  Effect.gen(function* notBound() {
    expect(yield* registryRead(() => json({ outcome: 'NOT_BOUND' })).run).toEqual(Option.none());
    const withoutKey = registryRead(() => json({ outcome: 'NOT_BOUND' }), { keys: 'none' });
    expect(yield* withoutKey.run).toEqual(Option.none());
    expect(withoutKey.observed.requests).toEqual([]);
  }),
);

it.effect('reports a credential lookup that is ambiguous as unavailable, not as a client without a credential', () =>
  Effect.gen(function* ambiguous() {
    const read = registryRead(() => json({ outcome: 'NOT_BOUND' }), { keys: 'ambiguous' });
    expect(Schema.is(StorefrontClientUnavailable)(yield* read.run.pipe(Effect.flip))).toBe(true);
    expect(read.observed.requests).toEqual([]);
  }),
);

it.effect('surfaces a refused Registry workload as a refusal the caller must classify, never as not bound', () =>
  Effect.gen(function* refusal() {
    const failure = yield* registryRead(forbiddenAnswer).run.pipe(Effect.flip);
    expect(Schema.is(StorefrontRegistryBindingRefused)(failure)).toBe(true);
  }),
);

const classified = (
  workload: { readonly active: boolean; readonly held: boolean },
  read: Effect.Effect<
    Option.Option<StorefrontClientBinding>,
    StorefrontRegistryBindingRefused | StorefrontClientUnavailable
  >,
) => {
  const logs: ReturnType<typeof Logger.formatStructured.log>[] = [];
  const logger = new Set([
    Logger.make((log) => {
      logs.push(Logger.formatStructured.log(log));
    }),
  ]);
  const binding = registryBindingOf({
    read: () => read,
    workload: () => Effect.succeed(workload),
  });
  return { logs, run: binding({ principalId, tenantId }).pipe(Effect.provideService(Logger.CurrentLoggers, logger)) };
};

it.effect('reports a refusal for a Principal that holds the storefront workload as a misconfiguration', () =>
  Effect.gen(function* misconfigured() {
    const { logs, run } = classified(
      { active: true, held: true },
      Effect.fail(new StorefrontRegistryBindingRefused({})),
    );
    expect(Schema.is(StorefrontClientUnavailable)(yield* run.pipe(Effect.flip))).toBe(true);
    const record = JSON.stringify(logs);
    expect(record).toContain('StorefrontClientRegistryMisconfigured');
    expect(record).not.toContain('signed-assertion');
  }),
);

it.effect('keeps a refusal for a Principal without an active storefront workload an unbound client', () =>
  Effect.gen(function* unbound() {
    for (const workload of [
      { active: false, held: false },
      { active: false, held: true },
    ]) {
      const { logs, run } = classified(workload, Effect.fail(new StorefrontRegistryBindingRefused({})));
      expect(yield* run).toEqual(Option.none());
      expect(logs).toEqual([]);
    }
  }),
);

it.effect('passes a binding and an owner outage through without asking for the workload', () =>
  Effect.gen(function* passesThrough() {
    const bound = Option.some({
      sellingLegalEntityIds: [legalEntityId],
      storefrontAppId: 'storefront-a',
      storefrontApplicationId: applicationId,
    });
    const { run } = classified({ active: true, held: true }, Effect.succeed(bound));
    expect(yield* run).toEqual(bound);
    const outage = classified({ active: true, held: true }, Effect.fail(new StorefrontClientUnavailable({})));
    expect(Schema.is(StorefrontClientUnavailable)(yield* outage.run.pipe(Effect.flip))).toBe(true);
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

it.effect('reaches only the Registry release and its two Reads', () =>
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
      `${base.origin}${base.pathname}/reads/storefront-consumer-endpoint`,
      `${base.origin}${base.pathname}/reads/storefront-consumer-endpoint?x=1`,
      `${base.origin}${base.pathname}/reads/storefront-consumer-endpoint/extra`,
      `${base.origin}${base.pathname}/reads/storefront-applications`,
      `${base.origin}${base.pathname}/storefront-registry/actions/register-storefront-consumer-endpoint`,
      'https://elsewhere.invalid/module-api/storefront-registry/build-1/storefront-registry-api/reads/resolve-storefront-client-binding',
    ]) {
      const refused = yield* Effect.flip(
        forwardStorefrontRegistryRelease(url, { method: 'POST' }).pipe(
          Effect.provideService(ActiveApplicationCompositionService, authority),
        ),
      );
      expect(Schema.is(StorefrontRegistryReleaseRefused)(refused)).toBe(true);
    }
    // Neither path accepts PUT.
    for (const operation of ['resolve-storefront-client-binding', 'storefront-consumer-endpoint']) {
      const refused = yield* Effect.flip(
        forwardStorefrontRegistryRelease(`${base.origin}${base.pathname}/reads/${operation}`, { method: 'PUT' }).pipe(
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
            Option.map((storefrontAppId) => ({
              sellingLegalEntityIds: [legalEntityId],
              storefrontAppId,
              storefrontApplicationId: applicationId,
            })),
          ),
        ),
  companyActive: () => Effect.succeed(true),
  credential: () => Effect.die('No credential is rechecked here'),
  edgeModuleReadable: () => Effect.succeed(true),
  workload: () => Effect.succeed({ active: true, held: true }),
  workloadActive: () => Effect.succeed(true),
});

it.effect('finds the client of a Storefront among the candidates by what Registry says of each', () =>
  Effect.gen(function* findsClient() {
    const admission = storefrontClientAdmissionOf(
      ports({ [otherPrincipalId]: 'storefront-b', [principalId]: 'storefront-a' }),
    );
    const find = (storefrontAppId: string, candidates: readonly string[]) =>
      admission.admitStorefrontClient({ candidates, legalEntityId, storefrontAppId, tenantId });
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
      admission.admitStorefrontClient({ candidates, legalEntityId, storefrontAppId: 'storefront-a', tenantId });
    expect(yield* find(['unreadable', principalId, otherPrincipalId])).toEqual(Option.some(principalId));
    expect(asked).toEqual(['unreadable', principalId]);
    expect(yield* find([otherPrincipalId])).toEqual(Option.none());
    const outage = yield* find([otherPrincipalId, 'unreadable']).pipe(Effect.flip);
    expect(Schema.is(StorefrontClientUnavailable)(outage)).toBe(true);
  }),
);

it.effect('uses one Registry answer per customer delegation and refuses a revoked company on the next one', () =>
  Effect.gen(function* customerDelegation() {
    const base = ports({ [otherPrincipalId]: 'storefront-a', [principalId]: 'storefront-a' });
    const asked: string[] = [];
    const admission = storefrontClientAdmissionOf({
      ...base,
      binding: (identity) => {
        asked.push(identity.principalId);
        return asked.length === 1
          ? base.binding(identity)
          : Effect.succeed(
              Option.some({
                sellingLegalEntityIds: ['30000000-0000-4000-8000-000000000002'],
                storefrontAppId: 'storefront-a',
                storefrontApplicationId: applicationId,
              }),
            );
      },
    });
    const delegate = admission.admitStorefrontClient({
      candidates: [principalId, otherPrincipalId],
      legalEntityId,
      storefrontAppId: 'storefront-a',
      tenantId,
    });
    expect(yield* delegate).toEqual(Option.some(principalId));
    expect(asked).toEqual([principalId]);
    expect(yield* Effect.flip(delegate)).toMatchObject({ reason: 'company_not_allowed' });
    expect(asked).toEqual([principalId, principalId]);
  }),
);
