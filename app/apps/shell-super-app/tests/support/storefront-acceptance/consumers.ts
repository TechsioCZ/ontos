import { Effect, Schema } from 'effect';

import { shellAuthenticationApiContract } from '../../../shared/browser-api.ts';
import { GatewayContextResponseSchema } from '../../../../../packages/shared-contracts/src/gateway-context.ts';
import type { World } from '../commerce-storefront-world.ts';
import { registry, send, uuid } from '../commerce-storefront-world.ts';

export const serviceKey = Effect.fn('RegistryFixture.service')(function* service(world: World) {
  const principalId = yield* uuid;
  yield* world.sql(`insert into core.principals (principal_id, tenant_id, kind, display_name, status)
      values ('${principalId}', '${world.tenantA}', 'service', 'Registry reader', 'active')`);
  yield* world.sql(`insert into core.access_workload_bindings (binding_id, incarnation, tenant_id, principal_id, workload_key, status)
      values ('${yield* uuid}', '${yield* uuid}', '${world.tenantA}', '${principalId}', 'commerce.storefront-registry.address-reader', 'active')`);
  return yield* world.bindKey(principalId, world.tenantA);
});

export const registryRead = Effect.fn('RegistryFixture.read')(function* request(
  world: World,
  secret: string,
  query: Schema.JsonObject,
  identity: { readonly storefrontAppId: string; readonly storefrontApplicationId: string; readonly tenantId: string },
) {
  const issued = yield* send(
    `${world.shellOrigin}${shellAuthenticationApiContract.apiPrefix}/auth/api-key/gateway-context`,
    {
      body: JSON.stringify({ audience: registry, compositionRevision: world.compositionRevision }),
      headers: { 'content-type': 'application/json', 'x-api-key': secret },
      method: 'POST',
    },
  );
  if (issued.status !== 200) {
    return yield* Effect.fail('The Shell refused the Registry workload');
  }
  const { apiBaseUrl, token } = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(GatewayContextResponseSchema))(
    issued.text,
  ).pipe(Effect.mapError(() => 'Invalid gateway context'));
  return yield* send(`${world.shellOrigin}${apiBaseUrl}/reads/storefront-addresses`, {
    body: JSON.stringify({ application: identity, query }),
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      'x-correlation-id': yield* uuid,
      'x-ontos-composition-revision': world.compositionRevision,
    },
    method: 'POST',
  });
});
