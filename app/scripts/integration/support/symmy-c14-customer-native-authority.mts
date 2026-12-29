import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import type { PgClient } from '@effect/sql-pg';
import { ConfigProvider, Effect, Layer, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';

import {
  bootstrapSymmyDemoCustomerAuthority,
  SymmyDemoCustomerAuthorityLive,
} from '../../demo/symmy-demo-customer-authority.mts';

/** Each invocation is a fresh boot, with the same configuration for acquisition and execution. */
export const runCustomerBootstrap = (connections: { readonly admin: string; readonly runtime: string }) =>
  Effect.gen(function* customerBootstrap() {
    const config = ConfigProvider.layer(
      ConfigProvider.fromUnknown({
        DATABASE_ADMIN_URL: connections.admin,
        DATABASE_URL: connections.runtime,
        ULTRAMODERN_DEPLOYMENT_ENVIRONMENT: 'stage',
      }),
    );
    const services = yield* Layer.build(SymmyDemoCustomerAuthorityLive.pipe(Layer.provideMerge(config)));
    return yield* bootstrapSymmyDemoCustomerAuthority('apply').pipe(Effect.provideContext(services));
  }).pipe(Effect.scoped);

const principalSchema = Schema.Struct({
  principalId: TrustedPrincipalContextSchema.fields.principalId,
  tenantId: TrustedPrincipalContextSchema.fields.tenantId,
});
export const customerFixtureUuid = Effect.gen(function* customerFixtureUuid() {
  const crypto = yield* SecureRandom.SecureRandom;
  return yield* crypto.uuidV4();
});

/** Explicit native fixture authority only. Business owner records are never created here. */
export const seedCustomerFixtureProviderPrincipal = Effect.fn('SymmyC14Customer.seedPrincipal')(function* seedPrincipal(
  admin: PgClient.PgClient,
  tenantId: string,
  kind: 'integration' | 'service',
  providerUserId: string,
) {
  const principalId = yield* customerFixtureUuid;
  const issuerPrincipalId = yield* customerFixtureUuid;
  const bindingId = yield* customerFixtureUuid;
  yield* admin`insert into core.principals(principal_id,tenant_id,kind,status,display_name)
    values(${principalId},${tenantId},${kind},'active','INTERNAL_C14 current machine fixture principal'),
      (${issuerPrincipalId},${tenantId},'human','active','INTERNAL_C14 actual provider key issuer')`;
  yield* admin`insert into core.principal_auth_bindings(principal_auth_binding_id,tenant_id,principal_id,authentication_namespace_id,provider,subject_type,provider_subject_id,status)
    values(${bindingId},${tenantId},${issuerPrincipalId},${STAFF_AUTHENTICATION_NAMESPACE_ID},'better_auth','user',${providerUserId},'active')`;
  return { ...(yield* Schema.decodeUnknownEffect(principalSchema)({ principalId, tenantId })), issuerPrincipalId };
});

export const bindCustomerFixtureProviderKey = Effect.fn('SymmyC14Customer.bindProviderKey')(function* bindProviderKey(
  admin: PgClient.PgClient,
  principal: typeof principalSchema.Type,
  providerKeyId: string,
) {
  const bindingId = yield* customerFixtureUuid;
  yield* admin`insert into core.principal_auth_bindings(principal_auth_binding_id,tenant_id,principal_id,authentication_namespace_id,provider,subject_type,provider_subject_id,status)
    values(${bindingId},${principal.tenantId},${principal.principalId},${STAFF_AUTHENTICATION_NAMESPACE_ID},'better_auth','api_key',${providerKeyId},'active')`;
});
