import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { Effect, Layer, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { decodeJwt } from 'jose';

import { makeCommerceExternalIdentityDeployment } from '../../api/auth/commerce-external-identity-deployment.ts';
import { makeAuthDatabase } from '../../api/auth/db/client.ts';
import { makeGatewayIssuerLayer } from '../../api/auth/gateway-issuer.ts';
import { makeShellAuthenticationApiRuntime } from '../../api/index.ts';
import { makeInstalledModuleCatalogLoader } from '../../api/modules/installed-module-catalog.ts';
import { shellAuthenticationApiContract } from '../../shared/browser-api.ts';
import { makeCompositionSnapshot } from '../fixtures/application-composition.ts';
import { templateDatabaseLayer, withAccessAdminCase } from '../support/access-admin-real-gate-fixture.ts';
import {
  customerContext,
  diagnostics,
  makeWorld,
  send,
  signIn,
  storefrontCorrelationId,
  uuid,
} from '../support/commerce-storefront-world.ts';
import type { World } from '../support/commerce-storefront-world.ts';
import { makeAuthenticationServiceDouble } from '../support/impersonation-service-doubles.ts';

/*
 * Delegation for a signed-in shop customer over the real parts: the production Shell API and its endpoints, a real
 * Commerce Portal session in the real Customer Context process, Core rows and the real access engine over one isolated
 * case database. Privacy is installed and enrolled but runs no process: the case presents its module key itself.
 */

const { apiPrefix } = shellAuthenticationApiContract;
const namespace = 'ontos.commerce.portal.better-auth.v1';
const TokenAnswerSchema = Schema.fromJsonString(Schema.Struct({ token: Schema.String }));
const SessionSchema = Schema.Struct({ session_id: Schema.String, user_id: Schema.String });

const post = Effect.fn(function* post(world: World, path: string, apiKey: string, body: Schema.JsonObject) {
  return yield* send(`${world.shellOrigin}${apiPrefix}${path}`, {
    body: JSON.stringify(body),
    headers: { 'content-type': 'application/json', 'x-api-key': apiKey, 'x-correlation-id': storefrontCorrelationId },
    method: 'POST',
  });
});

/** The customer's own first hop, exactly as the storefront edge asks for it, but for the Privacy audience. */
const customerAssertionForPrivacy = Effect.fn(function* firstHop(world: World) {
  const cookie = yield* signIn(world);
  const [row] = yield* world.accessCase.admin
    .unsafe(
      `select s.id as session_id, s.user_id from core.principal_auth_bindings b
       join commerce_auth.session s on s.user_id = b.provider_subject_id
       where b.principal_auth_binding_id = '${world.customer.authBindingId}'
       order by s.created_at desc limit 1`,
    )
    .pipe(Effect.orDie);
  const session = Schema.decodeUnknownSync(SessionSchema)(row);
  const answer = yield* post(world, '/auth/identity/external/gateway-context', world.edgeModule.secret, {
    audience: 'privacy',
    authenticationNamespaceId: namespace,
    authenticationRef: `better-auth-session:${namespace}:${session.session_id}`,
    channelClient: yield* world.accessToken(world.storefront),
    compositionRevision: world.compositionRevision,
    legalEntityId: world.companyA,
    providerSubjectId: session.user_id,
    sessionCredential: cookie,
    subjectType: 'user',
  });
  const log = answer.status === 200 ? '' : yield* diagnostics(world);
  expect({ status: answer.status, text: answer.text }, log).toMatchObject({ status: 200 });
  return { assertion: Schema.decodeUnknownSync(TokenAnswerSchema)(answer.text).token, cookie };
});

const delegate = Effect.fn(function* delegate(
  world: World,
  assertion: string,
  audience: string = customerContext,
  moduleKey: string = world.privacyModule.secret,
) {
  return yield* post(world, '/auth/delegated/gateway-context', moduleKey, {
    audience,
    compositionRevision: world.compositionRevision,
    exchangeId: yield* uuid,
    legalEntityScope: 'subject',
    subject: { _tag: 'Assertion', sourceAssertion: assertion },
  });
});

const expectDelegated = Effect.fn(function* expectDelegated(world: World, assertion: string, audience: string) {
  const answer = yield* delegate(world, assertion, audience);
  const log = answer.status === 200 ? '' : yield* diagnostics(world);
  expect({ status: answer.status, text: answer.text }, log).toMatchObject({ status: 200 });
  const source = decodeJwt(assertion);
  const delegated = decodeJwt(Schema.decodeUnknownSync(TokenAnswerSchema)(answer.text).token);
  expect(delegated).toMatchObject({
    act: { appId: 'privacy', principalId: world.privacyModule.principalId },
    aud: audience,
    exp: source.exp,
    iat: source.iat,
    ver: 3,
  });
  expect(delegated['principal']).toStrictEqual(source['principal']);
  return Schema.decodeUnknownSync(TokenAnswerSchema)(answer.text).token;
});

const expectStatus = Effect.fn(function* expectStatus(world: World, assertion: string, status: number, name: string) {
  const answer = yield* delegate(world, assertion);
  const log = answer.status === status ? '' : yield* diagnostics(world);
  expect({ name, status: answer.status }, log).toStrictEqual({ name, status });
});

/** Each Current fact is withdrawn in turn, with the same unexpired assertion, and restored. */
const followsCurrentFacts = Effect.fn(function* followsCurrentFacts(world: World, assertion: string) {
  const { sql } = world;
  const facts = [
    {
      name: 'the revalidation key is disabled',
      restore: `update auth.apikey set enabled = true where id = '${world.revalidator.providerKeyId}'`,
      withdraw: `update auth.apikey set enabled = false where id = '${world.revalidator.providerKeyId}'`,
    },
    {
      name: 'the storefront workload binding is revoked',
      restore: `update core.access_workload_bindings set status = 'active', revoked_at = null
        where principal_id = '${world.storefront.principalId}' and workload_key = 'commerce.storefront-client'`,
      withdraw: `update core.access_workload_bindings set status = 'revoked', revoked_at = now()
        where principal_id = '${world.storefront.principalId}' and workload_key = 'commerce.storefront-client'`,
    },
    {
      name: 'the customer binding is disabled',
      restore: `update core.principal_auth_bindings set status = 'active'
        where principal_auth_binding_id = '${world.customer.authBindingId}'`,
      withdraw: `update core.principal_auth_bindings set status = 'disabled'
        where principal_auth_binding_id = '${world.customer.authBindingId}'`,
    },
    {
      name: 'the customer is banned in the realm',
      restore: `update commerce_auth."user" set banned = false where id in (select provider_subject_id
        from core.principal_auth_bindings where principal_auth_binding_id = '${world.customer.authBindingId}')`,
      withdraw: `update commerce_auth."user" set banned = true where id in (select provider_subject_id
        from core.principal_auth_bindings where principal_auth_binding_id = '${world.customer.authBindingId}')`,
    },
    {
      name: 'Privacy is switched off for the Tenant',
      restore: `update core.tenant_module_states set state = 'active'
        where tenant_id = '${world.tenantA}' and module_key = 'privacy.core'`,
      withdraw: `update core.tenant_module_states set state = 'inactive'
        where tenant_id = '${world.tenantA}' and module_key = 'privacy.core'`,
    },
  ];
  for (const { name, restore, withdraw } of facts) {
    yield* sql(withdraw);
    yield* expectStatus(world, assertion, 403, name);
    yield* sql(restore);
  }
  yield* expectStatus(world, assertion, 200, 'every fact restored');
});

const relaysTheCustomer = Effect.fn(function* relaysTheCustomer(world: World) {
  const { assertion, cookie } = yield* customerAssertionForPrivacy(world);
  const delegated = yield* expectDelegated(world, assertion, customerContext);
  yield* expectDelegated(world, assertion, 'party-registry');

  // Single hop: the delegated assertion is addressed to its destination, which cannot relay it onwards either.
  expect((yield* delegate(world, delegated)).status).toBe(401);
  expect((yield* delegate(world, delegated, 'party-registry', world.customerModule.secret)).status).toBe(403);
  // Nothing else is a destination.
  for (const audience of ['shell-super-app', 'assortment', 'privacy']) {
    expect((yield* delegate(world, assertion, audience)).status).toBe(403);
  }

  yield* followsCurrentFacts(world, assertion);

  // Sign-out between the hops: the assertion is still unexpired, and no longer relayed.
  const signedOut = yield* world.portal('sign-out', { body: {}, cookie });
  expect(signedOut.status, signedOut.text).toBe(200);
  yield* expectStatus(world, assertion, 403, 'after sign-out');

  // The authentication owner cannot answer: unavailable, never an allow.
  const next = yield* customerAssertionForPrivacy(world);
  yield* expectStatus(world, next.assertion, 200, 'a new session');
  yield* world.processes.get(customerContext)?.child.kill().pipe(Effect.orDie) ?? Effect.void;
  yield* expectStatus(world, next.assertion, 503, 'Commerce is down');
});

it.layer(templateDatabaseLayer, { excludeTestServices: true, timeout: '240 seconds' })(
  'delegation for a signed-in shop customer',
  (suite) => {
    suite.effect(
      'relays an operator-granted customer once and follows every Current fact behind the session',
      () =>
        withAccessAdminCase((accessCase) =>
          Effect.scoped(
            Effect.gen(function* composedCustomerDelegation() {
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
                { customerDelegation: true },
              );
              yield* relaysTheCustomer(world);
            }).pipe(Effect.provide(Layer.mergeAll(NodeCrypto.layer, NodeServices.layer)), Effect.orDie),
          ),
        ),
      600_000,
    );
  },
);
