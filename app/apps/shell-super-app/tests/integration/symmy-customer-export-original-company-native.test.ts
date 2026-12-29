import {
  ActiveApplicationCompositionService,
  makeActiveApplicationCompositionService,
  makeDatabaseIdentityEnrollmentLive,
} from '@app/core-runtime';
import { makeDrizzleAccessWorkloadBindings } from '@app/core-runtime/access/enforcement';
import { LegalEntityIdSchema, PrincipalIdSchema, TenantIdSchema } from '@app/core-runtime/access/ids';
import { computeCanonicalValueHash } from '@app/core-runtime/actions/canonical-value-hash';
import { TrustedPrincipalContextSchema } from '@app/core-runtime/actions/principal-context';
import {
  RegisteredGatewayRouteScopeSchema,
  preserveSystemPrincipalContextTrust,
  readVerifiedGatewayRouteScope,
  readVerifiedOriginalAdmissionCustody,
} from '@app/core-runtime/auth/system-principal-context-provenance';
import { CoreDatabase, makeCoreDatabase, DATABASE_POOLS } from '@app/core-runtime/db/client';
import { makeIsolatedNativeDatabaseFixture } from '@app/core-runtime/testing/isolated-native-database';
import { makeModuleContractFixture } from '@app/core-runtime/testing/module-contract';
import { bindGatewayPrincipalVerifier } from '@app/gateway-principal-verifier/server';
import { GatewayContextProtectedHeaderSchema } from '@app/shared-contracts';
import { NodeServices } from '@effect/platform-node';
import { sql } from 'drizzle-orm';
import { Clock, Context, Effect, Layer, Predicate, Redacted, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { expect, it } from 'effect-rstest';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';

import { GatewayNativeEvidence } from '../../api/auth/gateway-native-evidence.ts';
import { GatewayNativeEvidenceLive } from '../../api/auth/gateway-native-evidence.service.ts';
import { SHELL_DATABASE_IDENTITY_ENROLLMENT } from '../../api/database-identity-enrollment.ts';
import { symmyRouteSourceWorkloads } from '../../api/symmy/native-evidence-policy.ts';
import { makeCompositionSnapshot } from '../fixtures/application-composition.ts';

// CI-only native fixture. No application data, original credentials or running services are used.
// PostgreSQL checks the composition expiry against clock_timestamp() when it publishes the snapshot.
it.layer(
  Layer.mergeAll(
    SecureRandom.layerWebCrypto,
    makeDatabaseIdentityEnrollmentLive(SHELL_DATABASE_IDENTITY_ENROLLMENT),
    NodeServices.layer,
  ),
  { excludeTestServices: true },
)((suite) => {
  suite.effect(
    'revoking the original customer-export company fences mint, onward selection and native owner receipt',
    () =>
      Effect.scoped(
        Effect.gen(function* customerExportOriginalCompanyNative() {
          const crypto = yield* SecureRandom.SecureRandom;
          const deployment = { appId: 'commerce-customer-context', buildMarker: 'export-company-proof' };
          const snapshot = yield* makeCompositionSnapshot(
            [
              makeModuleContractFixture({ ...deployment, moduleId: 'commerce.customer-context' }),
              makeModuleContractFixture({
                appId: 'party-registry',
                buildMarker: 'export-company-proof',
                moduleId: 'party.registry',
              }),
            ],
            600_000,
          );
          const fixture = yield* makeIsolatedNativeDatabaseFixture({
            compositionSnapshot: snapshot,
            databaseIdentities: SHELL_DATABASE_IDENTITY_ENROLLMENT,
            mode: 'schema-only',
            purpose: 'implementation-1096-registered-workload-gateway',
          });
          const admin = yield* makeCoreDatabase(fixture.connections.admin, DATABASE_POOLS.operator);
          const runtime = yield* makeCoreDatabase(fixture.connections.runtime, DATABASE_POOLS.ownerRequest);
          const tenantId = yield* crypto.uuidV4();
          const companyId = yield* crypto.uuidV4();
          const otherCompanyId = yield* crypto.uuidV4();
          const originalId = yield* crypto.uuidV4();
          const commerceId = yield* crypto.uuidV4();
          const partyId = yield* crypto.uuidV4();
          const authBindingId = yield* crypto.uuidV4();
          const originalBindingId = yield* crypto.uuidV4();
          const originalIncarnation = yield* crypto.uuidV4();
          const commerceBindingId = yield* crypto.uuidV4();
          const commerceIncarnation = yield* crypto.uuidV4();
          const partyBindingId = yield* crypto.uuidV4();
          const originalCompanyBindingId = yield* crypto.uuidV4();
          const namespace = 'test.symmy.customer-export.v1';
          const execute = (statement: Parameters<typeof admin.executor.execute>[0]) =>
            admin.executor.execute(statement, 'objects');
          yield* execute(sql`insert into core.tenants(tenant_id,slug,name,status,default_locale)
      values(${tenantId}::uuid,${tenantId},'Customer export company proof','active','en')`);
          yield* execute(sql`insert into core.legal_entities(legal_entity_id,tenant_id,legal_name,registration_country,registration_number,status)
      values(${companyId}::uuid,${tenantId}::uuid,'Export company','CZ','1','active'),
        (${otherCompanyId}::uuid,${tenantId}::uuid,'Other company','CZ','2','active')`);
          yield* execute(sql`insert into core.principals(principal_id,tenant_id,kind,display_name,status,system_workload_key)
      values(${originalId}::uuid,${tenantId}::uuid,'integration','Original export','active',null),
        (${commerceId}::uuid,${tenantId}::uuid,'system','Commerce export receiver','active','commerce.customer-context.customer-export'),
        (${partyId}::uuid,${tenantId}::uuid,'system','Party export receiver','active','party.registry.customer-export')`);
          yield* execute(sql`insert into core.principal_auth_bindings(principal_auth_binding_id,tenant_id,principal_id,authentication_namespace_id,provider,subject_type,provider_subject_id,status)
      values(${authBindingId}::uuid,${tenantId}::uuid,${originalId}::uuid,${namespace},'better_auth','api_key','synthetic-export-key','active')`);
          yield* execute(sql`insert into core.access_workload_bindings(binding_id,tenant_id,principal_id,workload_key,incarnation,status)
      values(${originalBindingId}::uuid,${tenantId}::uuid,${originalId}::uuid,'integration.symmy-customer-export',${originalIncarnation}::uuid,'active'),
        (${commerceBindingId}::uuid,${tenantId}::uuid,${commerceId}::uuid,'commerce.customer-context.customer-export',${commerceIncarnation}::uuid,'active'),
        (${partyBindingId}::uuid,${tenantId}::uuid,${partyId}::uuid,'party.registry.customer-export',${yield* crypto.uuidV4()}::uuid,'active')`);
          for (const [bindingId, companyBindingId] of [
            [originalBindingId, originalCompanyBindingId],
            [commerceBindingId, yield* crypto.uuidV4()],
            [partyBindingId, yield* crypto.uuidV4()],
          ]) {
            yield* execute(sql`insert into core.access_workload_company_bindings(company_binding_id,tenant_id,workload_binding_id,legal_entity_id,incarnation,status)
        values(${companyBindingId}::uuid,${tenantId}::uuid,${bindingId}::uuid,${companyId}::uuid,${yield* crypto.uuidV4()}::uuid,'active')`);
          }
          const native = Context.get(
            yield* Layer.build(GatewayNativeEvidenceLive.pipe(Layer.provide(Layer.succeed(CoreDatabase, runtime)))),
            GatewayNativeEvidence,
          );
          const original = yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)({
            authBindingId,
            authContextRef: 'better-auth-api-key:synthetic-export-key',
            authenticationNamespaceId: namespace,
            authMethod: 'api_key',
            principalId: originalId,
            tenantId,
          });
          const source = yield* symmyRouteSourceWorkloads('read', 'adminCustomerExport');
          const selectFirst = native.selectNativeReadReceiver(
            original,
            companyId,
            'commerce.customer-context.customer-export',
            source,
          );
          const first = yield* selectFirst;
          expect(first.principalId).toBe(commerceId);
          const route = yield* Schema.decodeUnknownEffect(RegisteredGatewayRouteScopeSchema)({
            legalEntityId: companyId,
            nativeReadReceiver: {
              bindingIncarnation: first.bindingIncarnation,
              enrollmentLegalEntityId: companyId,
              originalPrincipalId: originalId,
              originalWorkloadBindingIncarnation: first.originalWorkloadBindingIncarnation,
              originalWorkloadKey: first.originalWorkloadKey,
              workloadKey: 'commerce.customer-context.customer-export',
            },
            operations: [
              { entrypointKey: 'commerce.customer-context.api.customer-profile-export-page', schemaVersion: '1' },
            ],
            principalId: commerceId,
            routeId: yield* crypto.uuidV4(),
            routeKey: 'adminCustomerExport',
            routeRevision: '1',
            sourceRouteId: yield* crypto.uuidV4(),
            sourceRouteRevision: '1',
            tenantId,
          });
          const { privateKey, publicKey } = yield* Effect.promise(() =>
            generateKeyPair('EdDSA', { extractable: true }),
          );
          const publicJwk = yield* Effect.promise(() => exportJWK(publicKey));
          const now = Math.floor((yield* Clock.currentTimeMillis) / 1000);
          const header = GatewayContextProtectedHeaderSchema.make({ alg: 'EdDSA', kid: 'export-company', typ: 'JWT' });
          const sign = (claims: ConstructorParameters<typeof SignJWT>[0]) =>
            Effect.promise(() =>
              new SignJWT(claims)
                .setProtectedHeader(header)
                .setAudience(deployment.appId)
                .setSubject(commerceId)
                .setIssuer('https://export-company.test')
                .setJti(route.routeId)
                .setIssuedAt(now)
                .setExpirationTime(now + 300)
                .sign(privateKey),
            );
          const verify = (token: string) =>
            bindGatewayPrincipalVerifier(deployment.appId, deployment)
              .verifyAndRedeem(Redacted.make(`Bearer ${token}`), {
                environment: {
                  ONTOS_GATEWAY_ISSUER: 'https://export-company.test',
                  ONTOS_GATEWAY_PUBLIC_JWKS: JSON.stringify({
                    keys: [{ ...publicJwk, alg: 'EdDSA', kid: 'export-company', use: 'sig' }],
                  }),
                },
                redemption: { consume: () => Effect.void },
              })
              .pipe(
                Effect.provideService(
                  ActiveApplicationCompositionService,
                  makeActiveApplicationCompositionService(Effect.succeed(snapshot)),
                ),
              );
          const envelope = {
            compositionRevision: snapshot.composition.revision,
            principal: {
              authContextRef: `job:integration.symmy.route-read:run:${route.routeId}`,
              authMethod: 'system',
              principalId: commerceId,
              tenantId,
            },
            targetBuildMarker: deployment.buildMarker,
          };
          // All three bindings are live. Even a signed V4 with the exact IDs cannot stand in for the native route.
          const bare = yield* sign({
            ...envelope,
            ver: 4,
            workload: {
              admissionInvocationId: route.routeId,
              bindingIncarnation: first.bindingIncarnation,
              declarationKey: 'commerce.customer-context.customer-profile-export.read',
              entrypointKey: 'commerce.customer-context.api.customer-profile-export-page',
              jobKey: 'integration.symmy.route-read',
              legalEntityId: companyId,
              legalEntityScope: 'required',
              originalOwnerBindingIncarnation: first.bindingIncarnation,
              originalPrincipalId: originalId,
              originalWorkloadBindingIncarnation: first.originalWorkloadBindingIncarnation,
              originalWorkloadKey: first.originalWorkloadKey,
              runReference: route.routeId,
              schemaVersion: '1',
              sourceAppId: deployment.appId,
              sourceBuildMarker: deployment.buildMarker,
              sourceMode: 'admission',
              workloadKey: 'commerce.customer-context.customer-export',
            },
          });
          expect(Predicate.isTagged(yield* verify(bare).pipe(Effect.flip), 'ActionPrincipalInvalidError')).toBe(true);
          const principal = yield* verify(yield* sign({ ...envelope, routeScope: route, ver: 9 }));
          expect(readVerifiedOriginalAdmissionCustody(principal)).toBe('native_company');
          const requestHash = computeCanonicalValueHash({
            profileRef: { kind: 'RETAIL', resourceId: partyId, tenantId },
          });
          const delegated = yield* verify(
            yield* sign({
              ...envelope,
              act: { appId: 'party-registry', buildMarker: 'export-company-proof', principalId: partyId },
              routeScope: {
                ...route,
                nativeReadReceiver: { ...route.nativeReadReceiver, requestHash },
                operations: [
                  { entrypointKey: 'commerce.customer-context.api.customer-profile-read', schemaVersion: '1' },
                ],
              },
              ver: 10,
            }),
          );
          expect(readVerifiedOriginalAdmissionCustody(delegated)).toBe('native_company');
          expect(readVerifiedGatewayRouteScope(delegated)?.nativeReadReceiver?.requestHash).toBe(requestHash);
          const signedRoute = readVerifiedGatewayRouteScope(principal);
          if (signedRoute === undefined) {
            return yield* Effect.die('Native route verification did not preserve its proof');
          }
          const scope = preserveSystemPrincipalContextTrust(principal, {
            ...principal,
            correlationId: 'native-export-company-proof',
            legalEntityId: LegalEntityIdSchema.make(companyId),
          });
          const selectOnward = native.selectOnwardNativeReadReceiver({
            principal,
            routeScope: signedRoute,
            workloadKey: 'party.registry.customer-export',
          });
          const registry = makeDrizzleAccessWorkloadBindings({
            ...runtime,
            enrollment: SHELL_DATABASE_IDENTITY_ENROLLMENT,
          });
          const receive = registry.readWorkloadAuthority({
            principalId: PrincipalIdSchema.make(commerceId),
            scope,
            tenantId: TenantIdSchema.make(tenantId),
          });
          expect((yield* selectOnward).principalId).toBe(partyId);
          expect((yield* receive).workloadKeys.has('commerce.customer-context.customer-export')).toBe(true);

          // Revoke only the ORIGINAL company's registration, leaving the original workload and both receivers active.
          yield* execute(sql`update core.access_workload_company_bindings set status='revoked',revoked_at=now()
      where company_binding_id=${originalCompanyBindingId}::uuid`);
          expect(yield* selectFirst.pipe(Effect.flip)).toMatchObject({ code: 'forbidden' });
          expect(yield* selectOnward.pipe(Effect.flip)).toMatchObject({ code: 'forbidden' });
          expect((yield* receive).workloadKeys.size).toBe(0);
          const replacement = yield* crypto.uuidV4();
          yield* execute(sql`insert into core.access_workload_company_bindings(company_binding_id,tenant_id,workload_binding_id,legal_entity_id,incarnation,status)
      values(${replacement}::uuid,${tenantId}::uuid,${originalBindingId}::uuid,${otherCompanyId}::uuid,${yield* crypto.uuidV4()}::uuid,'active')`);
          expect(yield* selectFirst.pipe(Effect.flip)).toMatchObject({ code: 'forbidden' });
          expect(yield* selectOnward.pipe(Effect.flip)).toMatchObject({ code: 'forbidden' });
          expect((yield* receive).workloadKeys.size).toBe(0);
          yield* execute(
            sql`update core.access_workload_company_bindings set legal_entity_id=${companyId}::uuid where company_binding_id=${replacement}::uuid`,
          );
          expect((yield* selectFirst).principalId).toBe(commerceId);
          expect((yield* selectOnward).principalId).toBe(partyId);
          expect((yield* receive).workloadKeys.has('commerce.customer-context.customer-export')).toBe(true);
          yield* execute(
            sql`update core.access_workload_bindings set incarnation=${yield* crypto.uuidV4()}::uuid where binding_id=${originalBindingId}::uuid`,
          );
          expect(yield* selectOnward.pipe(Effect.flip)).toMatchObject({ code: 'forbidden' });
          expect((yield* receive).workloadKeys.size).toBe(0);
          return yield* Effect.void;
        }),
      ),
  );
});
