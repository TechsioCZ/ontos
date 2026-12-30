import { PrincipalResolver } from '@app/core-runtime';
import { Effect, Layer, Predicate, Redacted, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { ApiKeyService } from '../../apps/shell-super-app/api/auth/api-key-service.ts';
import {
  ExternalIdentityHttpConfigurationSchema,
  ExternalIdentityHttpConfigurationService,
  ExternalIdentityWorkloadAuthorization,
  externalIdentityWorkloadAuthorizationLive,
} from '../../apps/shell-super-app/api/auth/external-identity/index.ts';
import {
  StorefrontClientAdmission,
  storefrontClientAdmissionOf,
} from '../../apps/shell-super-app/api/auth/storefront-client/admission.ts';
import {
  makeApiKeyServiceDouble,
  makePrincipalResolverDouble,
} from '../../apps/shell-super-app/tests/support/identity-service-doubles.ts';
import {
  enrolledModuleCredentials,
  noInternalWorkloadPrincipals,
} from '../../apps/shell-super-app/tests/support/module-credential-enrolment.ts';
import { WorkloadKeySchema } from '../../packages/core-runtime/src/authorization/access-declaration.ts';
import { STOREFRONT_CLIENT_WORKLOAD_KEY } from '../../packages/shared-contracts/src/gateway-context.ts';
import { commercePortalPrincipal, reviewedWorkloadBindings, storefrontPrincipal } from '../demo/permissions.mts';
import {
  COMMERCE_PORTAL_NAMESPACE,
  commercePortalExternalIdentityDeployment,
} from '../demo/commerce-portal-deployment.mts';
import type { CommercePortalWorkload } from '../demo/commerce-portal-deployment.mts';
import { demoTenantId } from '../demo/fixture-ids.mts';
import { withPortalWorkloads } from '../../../ops/zerops-stable/gha-bootstrap.mjs';

/*
 * The Commerce portal's key reaches Core's external identity endpoints (binding read, reserve, activate) through the
 * Shell's real workload authorization: the authentication that keeps every Principal that ever held the storefront
 * workload token-only, and the deployment grants derived exactly as the demo stack and the STABLE bootstrap derive
 * them. Only the key store and the workload registry are fixtures, and the registry answers from the bindings the demo
 * seed and the STABLE bootstrap actually write. Registering the portal as a storefront client refused every binding read
 * on STABLE (403, the shopper stuck on "Ověřuji…"); a test double that answered "not a storefront client" for everyone
 * hid it.
 */

const staffNamespace = 'ontos.staff.better-auth.v1';
const authBindingId = '45000000-0000-4000-8000-000000000001';

interface Binding {
  readonly principalId: string;
  readonly workloadKey: string;
}

const portalWorkload = (principalId: string): CommercePortalWorkload => ({
  apiKeyName: commercePortalPrincipal.apiKeyName,
  displayName: commercePortalPrincipal.displayName,
  legalEntityId: commercePortalPrincipal.legalEntityId,
  principalId,
  tenantId: demoTenantId,
});

const PrincipalIdSchema = Schema.String.check(Schema.isUUID()).pipe(Schema.brand('PrincipalId'));
const StageRegistrationsSchema = Schema.Struct({
  tenants: Schema.Tuple([
    Schema.Struct({
      workloads: Schema.Array(Schema.Struct({ principalId: PrincipalIdSchema, workloadKey: WorkloadKeySchema })),
    }),
  ]),
});

/** The bindings the STABLE bootstrap registers for the portal of one storefront tenant. */
const stageBindings = (principalId: string): readonly Binding[] =>
  Schema.decodeUnknownSync(StageRegistrationsSchema)(
    withPortalWorkloads({ schemaVersion: 1, tenants: [{ tenantId: demoTenantId, workloads: [] }] }, [
      portalWorkload(principalId),
    ]),
  ).tenants[0].workloads;

const unconfigured = () => Effect.die('Only the storefront workload fact is read on this path');

/** The Shell's authorization, with the key store resolving `principalId` and the registry holding `bindings`. */
const authorizationFor = (principalId: string, bindings: readonly Binding[]) => {
  const deployment = commercePortalExternalIdentityDeployment([portalWorkload(commercePortalPrincipal.principalId)]);
  const configuration = Schema.decodeUnknownSync(ExternalIdentityHttpConfigurationSchema)({
    grants: deployment.grants.map((grant) => ({ ...grant, workloadPrincipalId: principalId })),
    providerEndpointAudience: deployment.providerEndpointAudience,
  });
  const admission = storefrontClientAdmissionOf({
    binding: unconfigured,
    companyActive: unconfigured,
    credential: unconfigured,
    edgeModuleReadable: unconfigured,
    workload: (identity) => {
      const held = bindings.some(
        (binding) =>
          binding.principalId === identity.principalId && binding.workloadKey === STOREFRONT_CLIENT_WORKLOAD_KEY,
      );
      return Effect.succeed({ active: held, held });
    },
    workloadActive: unconfigured,
  });
  return Layer.mergeAll(
    noInternalWorkloadPrincipals,
    Layer.succeed(
      ApiKeyService,
      makeApiKeyServiceDouble({ verify: () => Effect.succeed({ providerKeyId: 'portal-key' }) }),
    ),
    Layer.succeed(ExternalIdentityHttpConfigurationService, configuration),
    Layer.succeed(
      PrincipalResolver,
      makePrincipalResolverDouble({
        authenticationNamespaceId: staffNamespace,
        resolveBetterAuthApiKey: () =>
          Effect.succeed({
            authBindingId,
            displayName: 'commerce-portal',
            principalId,
            principalKind: 'service' as const,
            tenantId: demoTenantId,
          }),
      }),
    ),
    Layer.succeed(StorefrontClientAdmission, admission),
    externalIdentityWorkloadAuthorizationLive.pipe(Layer.provide(enrolledModuleCredentials([]))),
  );
};

const authorizeRead = Effect.fnUntraced(function* authorizeRead(principalId: string, bindings: readonly Binding[]) {
  const services = yield* Layer.build(authorizationFor(principalId, bindings));
  return yield* ExternalIdentityWorkloadAuthorization.pipe(
    Effect.flatMap((authorization) =>
      authorization.authorize({
        apiKey: Redacted.make('portal-api-key'),
        operation: 'read',
        targetAuthenticationNamespaceId: COMMERCE_PORTAL_NAMESPACE,
      }),
    ),
    Effect.provideContext(services),
  );
});

it.effect('admits the portal binding read for the portal the demo seed and the STABLE bootstrap register', () =>
  Effect.gen(function* portalReads() {
    const portal = commercePortalPrincipal.principalId;
    for (const bindings of [reviewedWorkloadBindings(), stageBindings(portal)]) {
      const principal = yield* authorizeRead(portal, bindings);
      expect(principal.principalId).toBe(portal);
    }
  }),
);

it.effect('still refuses a storefront client key there, with the grant and all', () =>
  Effect.gen(function* storefrontKeyRefused() {
    const failure = yield* authorizeRead(storefrontPrincipal.principalId, reviewedWorkloadBindings()).pipe(Effect.flip);
    expect(Predicate.isTagged(failure, 'ExternalIdentityWorkloadForbiddenError')).toBe(true);
  }),
);
