import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { DateTime, Effect, Layer, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { registryRead, serviceKey } from '../support/storefront-acceptance/consumers.ts';
import { StorefrontHostBindingsResponseSchema } from '../../../../packages/commerce-storefront-api-contracts/src/host-bindings.ts';
import { makeCommerceExternalIdentityDeployment } from '../../api/auth/commerce-external-identity-deployment.ts';
import { makeAuthDatabase } from '../../api/auth/db/client.ts';
import { makeGatewayIssuerLayer } from '../../api/auth/gateway-issuer.ts';
import { makeShellAuthenticationApiRuntime } from '../../api/index.ts';
import { makeInstalledModuleCatalogLoader } from '../../api/modules/installed-module-catalog.ts';
import { makeCompositionSnapshot } from '../fixtures/application-composition.ts';
import { templateDatabaseLayer, withAccessAdminCase } from '../support/access-admin-real-gate-fixture.ts';
import {
  ComposedFixtureFailure,
  diagnostics,
  during,
  expectProblem,
  instantAhead,
  makeWorld,
  registry,
  seedStorefront,
  unavailableOwner,
  uuid,
} from '../support/commerce-storefront-world.ts';
import type { Answer, World } from '../support/commerce-storefront-world.ts';
import { staffRequest } from '../support/storefront-acceptance/world.ts';
import { makeAuthenticationServiceDouble } from '../support/impersonation-service-doubles.ts';

/*
 * The host binding read (#1568, F15) on the real chain: the real Shell issues the credential, the real edge relays the
 * client's own identity to the real Storefront Registry, which answers from its own tables. Hosts are fixtures; the
 * reservation rows are what the Registry's claim Action writes.
 */

const SECOND_APP = 'shop-eu';
const HostBindingsSchema = Schema.fromJsonString(StorefrontHostBindingsResponseSchema);

const reserve = Effect.fn(function* reserve(
  world: World,
  input: {
    readonly applicationId: string;
    readonly host: string;
    readonly revision: number;
    readonly state: 'CURRENT' | 'RELEASED';
    readonly tenantId: string;
  },
) {
  yield* world.sql(
    `insert into storefront_registry.storefront_host_reservations
       (host, host_normalizer_version, tenant_id, storefront_application_id, state, current_revision)
     values ('${input.host}', 1, '${input.tenantId}', '${input.applicationId}', '${input.state}', ${input.revision})`,
  );
});

const hostsOf = Effect.fn(function* hostsOf(world: World, answer: Answer) {
  const log = answer.status === 200 ? '' : yield* diagnostics(world);
  expect({ status: answer.status, text: answer.text }, log).toMatchObject({ status: 200 });
  expect(answer.headers.get('cache-control')).toBe('no-store');
  return Schema.decodeUnknownSync(HostBindingsSchema)(answer.text);
});

const scopedReads = Effect.fn('RegistryFixture.scopedReads')(function* scoped(
  world: World,
  secondApplicationId: string,
) {
  const search = yield* serviceKey(world);
  const publication = yield* serviceKey(world);
  const tenantId = world.tenantA;
  const application = { storefrontAppId: 'shop-cz', storefrontApplicationId: world.applicationId, tenantId };
  const member = yield* world.accessCase.scopeFor('member');
  const staff = yield* world.bindKey(member.principalId, tenantId);
  yield* world.accessCase.assignRole({
    capabilityKeys: [
      'commerce.storefront-registry.storefront-application.revise',
      'commerce.storefront-registry.storefront-address.change',
      'commerce.storefront-registry.storefront-language.change',
      'commerce.storefront-registry.storefront-reader.manage',
    ],
    persona: 'member',
  });
  const revision = {
    action: 'revise-storefront-application',
    body: {
      allowedChannels: ['B2C'],
      allowedOrigins: [],
      effectiveInterval: { effectiveFrom: DateTime.formatIso(yield* instantAhead(world, '0 seconds')) },
      expectedRevision: 1,
      lifecycle: 'ACTIVE',
      reason: 'Scope each address workload to the first application',
      routing: {
        indexable: true,
        languages: [
          {
            catalogLocale: 'cs-CZ',
            enabled: true,
            language: 'cs',
            namespaces: { content: 'clanky', product: 'produkt', productCategory: 'kategorie' },
            preferredHost: 'obchod.example.cz',
          },
        ],
        siteScopes: [{ host: 'obchod.example.cz', pathPrefix: '/' }],
      },
      storefrontApplicationRef: {
        moduleId: 'commerce.storefront-registry',
        resourceId: world.applicationId,
        resourceType: 'commerce.storefront-registry.storefront-application',
        tenantId,
      },
    },
    module: registry,
  };
  const denied = yield* staffRequest({ secret: search.secret, world }, revision);
  expect(denied.status, denied.text).toBe(403);
  // The general revision cannot enable a language, even for an application administrator.
  expect((yield* staffRequest({ secret: staff.secret, world }, revision)).status).toBe(409);
  const transition = (expectedRevision: number, operation: 'CREATE' | 'ENABLE') => ({
    action: 'change-storefront-language',
    body: {
      expectedRevision,
      language: 'cs',
      languages: revision.body.routing.languages.map((route) => ({ ...route, enabled: operation === 'ENABLE' })),
      operation,
      reason: 'Enable Czech through its own protected language operation',
      storefrontApplicationRef: revision.body.storefrontApplicationRef,
    },
    module: registry,
  });
  const create = transition(1, 'CREATE');
  expect((yield* staffRequest({ secret: search.secret, world }, create)).status).toBe(403);
  const created = yield* staffRequest({ secret: staff.secret, world }, create);
  expect(created.status, created.text).toBe(200);
  const enable = { ...transition(2, 'ENABLE'), idempotencyKey: yield* uuid };
  expect((yield* staffRequest({ secret: search.secret, world }, enable)).status).toBe(403);
  const enabled = yield* staffRequest({ secret: staff.secret, world }, enable);
  expect(enabled.status, enabled.text).toBe(200);
  const replayed = yield* staffRequest({ secret: staff.secret, world }, enable);
  expect(replayed.status, replayed.text).toBe(200);
  expect(replayed.text).toBe(enabled.text);
  const revised = yield* staffRequest(
    { secret: staff.secret, world },
    { ...revision, body: { ...revision.body, expectedRevision: 3 } },
  );
  expect(revised.status, revised.text).toBe(200);
  const grant = (readerPrincipalId: string, purpose: string, operation = 'GRANT', expectedRevision = 0) => ({
    action: 'manage-storefront-reader',
    body: {
      application,
      expectedRevision,
      operation,
      purpose,
      readerPrincipalId,
      reason: 'Authorize a scoped Registry workload',
    },
    module: registry,
  });
  const readerStaff = { secret: staff.secret, world };
  const searchGrant = grant(search.principalId, 'SEARCH');
  expect((yield* staffRequest({ secret: search.secret, world }, searchGrant)).status).toBe(403);
  expect((yield* staffRequest(readerStaff, searchGrant)).status).toBe(200);
  expect((yield* staffRequest(readerStaff, grant(search.principalId, 'PUBLICATION'))).status).toBe(409);
  expect((yield* staffRequest(readerStaff, grant(publication.principalId, 'PUBLICATION'))).status).toBe(200);
  const productId = yield* uuid;
  const command = {
    action: 'change-storefront-address',
    body: {
      application,
      disposition: 'CANONICAL',
      expectedRevision: 0,
      host: 'obchod.example.cz',
      language: 'cs',
      path: '/produkt/a',
      reason: 'Exercise the scoped product link',
      target: {
        kind: 'PRODUCT',
        productRef: {
          moduleId: 'commerce.catalog',
          resourceId: productId,
          resourceType: 'commerce.catalog.product',
          tenantId,
        },
      },
    },
    idempotencyKey: yield* uuid,
    module: registry,
  };
  const operator = { secret: staff.secret, world };
  const change = yield* staffRequest(operator, command);
  expect(change.status, change.text).toBe(200);
  const replay = yield* staffRequest(operator, command);
  expect(replay.status, replay.text).toBe(200);
  expect(replay.text).toBe(change.text);
  const alias = {
    ...command,
    body: { ...command.body, disposition: 'TEMPORARY', expectedRevision: 1, path: '/campaign' },
  };
  const conflict = yield* staffRequest(operator, alias);
  expect(conflict.status, conflict.text).toBe(409);
  expect(conflict.text).toContain('action_request_hash_conflict');
  const campaign = { ...alias, idempotencyKey: yield* uuid };
  expect((yield* staffRequest({ secret: publication.secret, world }, campaign)).status).toBe(403);
  const added = yield* staffRequest(operator, campaign);
  expect(added.status, added.text).toBe(200);
  // The rejected callers cannot write a revision. The successful replay must not duplicate it.
  for (const [key, deniedPrincipal] of [
    ['change-storefront-address', publication.principalId],
    ['change-storefront-language', search.principalId],
    ['manage-storefront-reader', search.principalId],
  ] as const) {
    const evidence = yield* world.accessCase.admin
      .unsafe<{ readonly outcome: string; readonly principal: string }>(
        `select distinct a.principal_id::text as principal, a.outcome from core.audit_events a
       join core.action_invocations i on i.action_invocation_id=a.action_invocation_id and i.tenant_id=a.tenant_id
       where a.tenant_id=$1 and i.action_key=$2`,
        [tenantId, `commerce.storefront-registry.${key}`],
      )
      .pipe(Effect.orDie);
    expect(evidence, key).toContainEqual({ outcome: 'succeeded', principal: member.principalId });
    expect(evidence, key).toContainEqual({ outcome: 'denied', principal: deniedPrincipal });
  }
  const read = (secret: string, query: Schema.JsonObject, identity: Parameters<typeof registryRead>[3] = application) =>
    registryRead(world, secret, query, identity).pipe(Effect.orDie);
  const links = { _tag: 'LINKS', language: 'cs', productIds: [productId] };
  const inventory = { _tag: 'INVENTORY', area: { host: 'obchod.example.cz', pathPrefix: '/' }, limit: 10 };
  const found = yield* read(search.secret, links);
  expect(found.status, found.text).toBe(200);
  expect(found.text).toContain('https://obchod.example.cz/produkt/a');
  expect((yield* read(search.secret, inventory)).status).toBe(403);
  const page = yield* read(publication.secret, inventory);
  expect(page.status, page.text).toBe(200);
  expect(page.text).toContain('COMPLETE');
  expect(page.text).toContain('/campaign');
  expect(page.text).toContain('TEMPORARY');
  expect(found.text).not.toContain('/campaign');
  expect(
    (yield* read(publication.secret, inventory, {
      storefrontAppId: SECOND_APP,
      storefrontApplicationId: secondApplicationId,
      tenantId,
    })).status,
  ).toBe(403);
  expect(
    (yield* read(publication.secret, inventory, { ...application, tenantId: world.foreignShop.tenantId })).status,
  ).toBe(403);
  expect((yield* staffRequest(readerStaff, grant(publication.principalId, 'PUBLICATION', 'REVOKE', 1))).status).toBe(
    200,
  );
  expect((yield* read(publication.secret, inventory)).status).toBe(403);
  expect((yield* read(search.secret, links)).status).toBe(200);
  yield* world.sql(
    `update core.access_workload_bindings set status='revoked', revoked_at=now() where principal_id='${search.principalId}'`,
  );
  expect((yield* read(search.secret, links)).status).toBe(403);
});

const readsOwnBindingOnly = withAccessAdminCase((accessCase) =>
  Effect.scoped(
    Effect.gen(function* hostBindings() {
      const [companyA = ''] = accessCase.companies;
      const world = yield* makeWorld(
        accessCase,
        {
          makeAuthDatabase,
          makeAuthenticationServiceDouble,
          makeCommerceExternalIdentityDeployment,
          makeCompositionSnapshot,
          makeGatewayIssuerLayer,
          makeInstalledModuleCatalogLoader,
          makeShellAuthenticationApiRuntime,
        },
        {
          additionalStorefronts: [{ sellingLegalEntityIds: [companyA], storefrontAppId: SECOND_APP }],
          routeDeadlineMillis: 60_000,
        },
      );
      const second = world.additionalStorefronts.at(0);
      if (second === undefined) {
        return yield* new ComposedFixtureFailure({ reason: 'The world has no second storefront' });
      }
      const secondApplicationId = yield* seedStorefront(world.accessCase, {
        allowedChannels: '["B2C"]',
        appId: SECOND_APP,
        client: second,
        tenantId: world.tenantA,
      });
      const [foreignApplication] = yield* world.accessCase.admin
        .unsafe<{ readonly storefront_application_id: string }>(
          `select storefront_application_id from storefront_registry.storefront_applications
           where tenant_id = '${world.foreignShop.tenantId}' and storefront_app_id = 'shop-sk'`,
        )
        .pipe(Effect.orDie);
      if (foreignApplication === undefined) {
        return yield* new ComposedFixtureFailure({ reason: 'The foreign Tenant has no registered application' });
      }
      yield* reserve(world, {
        applicationId: foreignApplication.storefront_application_id,
        host: 'cizi.example.cz',
        revision: 1,
        state: 'CURRENT',
        tenantId: world.foreignShop.tenantId,
      });

      const first = { applicationId: world.applicationId, tenantId: world.tenantA };
      yield* reserve(world, { ...first, host: 'obchod.example.cz', revision: 2, state: 'CURRENT' });
      yield* reserve(world, { ...first, host: 'a.obchod.example.cz', revision: 1, state: 'CURRENT' });
      yield* reserve(world, { ...first, host: 'stary.example.cz', revision: 3, state: 'RELEASED' });
      yield* reserve(world, {
        applicationId: secondApplicationId,
        host: 'shop-eu.example.cz',
        revision: 1,
        state: 'CURRENT',
        tenantId: world.tenantA,
      });

      const firstToken = yield* world.accessToken(world.storefront);
      const secondToken = yield* world.accessToken(second);
      const ask = (bearer: string) => world.storefrontCall({ bearer, path: 'context?view=routing' });

      // Each credential reads its own application, its Tenant and its Current hosts, ordered, and nothing of the other.
      const own = yield* hostsOf(world, yield* ask(firstToken));
      expect(own).toStrictEqual({
        hosts: [
          { host: 'a.obchod.example.cz', revision: 1 },
          { host: 'obchod.example.cz', revision: 2 },
        ],
        routing: { indexable: false, languages: [] },
        storefrontAppId: 'shop-cz',
        storefrontApplicationId: world.applicationId,
        tenantId: world.tenantA,
      });
      const other = yield* hostsOf(world, yield* ask(secondToken));
      expect(other).toStrictEqual({
        hosts: [{ host: 'shop-eu.example.cz', revision: 1 }],
        routing: { indexable: false, languages: [] },
        storefrontAppId: SECOND_APP,
        storefrontApplicationId: secondApplicationId,
        tenantId: world.tenantA,
      });

      // Nothing of the request can name another application, host or Tenant: a query member is refused, with none of
      // the other application's hosts in the answer.
      const named = yield* world.storefrontCall({
        bearer: firstToken,
        path: `context?view=routing&host=shop-eu.example.cz&storefrontAppId=${SECOND_APP}`,
      });
      yield* expectProblem(world, named, 400, 'REQUEST_INVALID');
      expect(named.text).not.toContain('shop-eu.example.cz');
      expect(yield* hostsOf(world, yield* ask(firstToken))).toStrictEqual(own);

      yield* scopedReads(world, secondApplicationId);
      const refreshed = yield* ask(firstToken);
      expect(refreshed.text).not.toContain('readers');
      expect(refreshed.text).toContain('cs-CZ');

      // A release is the next read's answer: the host stops being listed with no wait.
      yield* world.sql(
        `update storefront_registry.storefront_host_reservations set state = 'RELEASED', current_revision = 2
         where host = 'a.obchod.example.cz'`,
      );
      expect((yield* hostsOf(world, yield* ask(firstToken))).hosts).toStrictEqual([
        { host: 'obchod.example.cz', revision: 2 },
      ]);

      // Another Tenant's credential reads that Tenant's own application, never this Tenant's hosts.
      const foreign = yield* hostsOf(world, yield* ask(yield* world.accessToken(world.foreignShop)));
      expect(foreign).toStrictEqual({
        hosts: [{ host: 'cizi.example.cz', revision: 1 }],
        routing: { indexable: false, languages: [] },
        storefrontAppId: 'shop-sk',
        storefrontApplicationId: foreignApplication.storefront_application_id,
        tenantId: world.foreignShop.tenantId,
      });

      // A suspended application and a revoked credential read nothing, and the other application is untouched.
      yield* world.sql(
        `insert into storefront_registry.storefront_application_revisions
           (tenant_id, storefront_application_id, revision_number, allowed_channels, lifecycle, effective_from, reason,
            action_invocation_id, acting_principal_id)
         values ('${world.tenantA}', '${secondApplicationId}', 2, '["B2C"]'::jsonb, 'SUSPENDED',
                 now() - interval '1 hour', 'D24 fixture', '${yield* uuid}', '${yield* uuid}')`,
      );
      yield* world.sql(
        `update storefront_registry.storefront_applications set current_revision = 2
         where storefront_application_id = '${secondApplicationId}'`,
      );
      const suspended = yield* ask(secondToken);
      yield* expectProblem(world, suspended, 403, 'STOREFRONT_NOT_CURRENT');
      expect(suspended.text).not.toContain('shop-eu.example.cz');
      expect((yield* hostsOf(world, yield* ask(firstToken))).storefrontAppId).toBe('shop-cz');
      // A Draft application, which never served, reads nothing either: not Current, like a suspended one.
      for (const draftClient of [world.unregistered, world.foreignStorefront]) {
        const draft = yield* ask(yield* world.accessToken(draftClient));
        yield* expectProblem(world, draft, 403, 'STOREFRONT_NOT_CURRENT');
        expect(draft.text).not.toContain('"hosts"');
      }
      yield* world.sql(`update auth.apikey set enabled = false where id = '${world.storefront.providerKeyId}'`);
      yield* expectProblem(world, yield* ask(firstToken), 401, 'STOREFRONT_AUTHENTICATION_FAILED');
      yield* world.sql(`update auth.apikey set enabled = true where id = '${world.storefront.providerKeyId}'`);

      // The Registry unreachable is unavailable, never an empty list.
      const down = yield* during(world, unavailableOwner(registry), ask(firstToken));
      yield* expectProblem(world, down, 503, 'AUTHORIZATION_UNAVAILABLE');
      expect(down.text).not.toContain('"hosts"');
      return yield* Effect.void;
    }).pipe(Effect.provide(Layer.mergeAll(NodeCrypto.layer, NodeServices.layer)), Effect.orDie),
  ),
);

it.layer(templateDatabaseLayer, { excludeTestServices: true, timeout: '300 seconds' })(
  'host bindings on the Commerce Storefront API',
  (suite) => {
    suite.effect(
      'answers each credential its own application, Tenant and Current hosts and nothing of another',
      () => readsOwnBindingOnly,
      1_200_000,
    );
  },
);
