import { randomUUID } from 'node:crypto';

import { Effect } from 'effect';

import type { AccessAdminCase } from './access-admin-real-gate-fixture.ts';
import { coreIdentityGrant, sqlOf } from './commerce-storefront-customer.ts';

/*
 * What the composed world adds when its customers enroll through the owners' own public flow (E29 #1998, lane w93): the
 * service credential Customer Context presents to Core's identity API, the operator's grants of that credential, the
 * realm's questions it may be asked, and the process settings of the two transports the flow needs (`COMMERCE_CORE_IDENTITY_BASE_URL`, `COMMERCE_TENANT_CREDENTIALS`
 * and the realm's mail, `RESEND_API_URL`, which the suite captures).
 */

export interface EnrollmentOption {
  /** The certificate file the realm's process trusts, for the https mail endpoint the suite serves. */
  readonly mailCertificateFile: string;
  /** The endpoint the realm's mail goes to (`RESEND_API_URL`). */
  readonly mailEndpoint: string;
}

export interface CoreIdentityClient {
  readonly grants: readonly ReturnType<typeof coreIdentityGrant>[];
  readonly principalId: string;
  readonly secret: string;
  readonly tenantId: string;
}

type WorkloadKey = (
  tenantId: string,
  workload: 'module',
) => Effect.Effect<{ readonly principalId: string; readonly secret: string }>;

/**
 * A service Principal that holds the identity-provider workload, its managed API key and the operator's grants of the five
 * identity operations in the Commerce Portal namespace for the Tenant.
 */
export const provisionCoreIdentityClient = Effect.fn('EnrollmentWorld.provisionCoreIdentityClient')(
  function* provisionCoreIdentityClient(accessCase: AccessAdminCase, principal: WorkloadKey, tenantId: string) {
    const created = yield* principal(tenantId, 'module');
    yield* sqlOf(accessCase)(
      `insert into core.access_workload_bindings (binding_id, incarnation, tenant_id, principal_id, workload_key, status)
       values ('${randomUUID()}', '${randomUUID()}', '${tenantId}', '${created.principalId}', 'core.identity-provider', 'active')`,
    );
    return {
      grants: (['activate', 'read', 'reserve', 'resolve', 'status'] as const).map((operation) =>
        coreIdentityGrant(operation, created.principalId, tenantId),
      ),
      principalId: created.principalId,
      secret: created.secret,
      tenantId,
    } satisfies CoreIdentityClient;
  },
);

/** The operator's grants of the world, with those of the credential of Customer Context's Core identity calls. */
export const withCoreIdentityGrants = <Setup extends { readonly grants: readonly unknown[] }>(
  setup: Setup,
  client: CoreIdentityClient | undefined,
): Setup & { readonly grants: readonly unknown[] } => ({
  ...setup,
  grants: [...setup.grants, ...(client?.grants ?? [])],
});

/**
 * The workloads the realm answers the Shell's question about an authentication for: the storefronts, the revalidators and
 * the credential of Customer Context's own Core identity calls.
 */
export const verificationWorkloadsOf = (
  known: readonly { readonly principalId: string; readonly tenantId: string }[],
  client: CoreIdentityClient | undefined,
) => {
  const workloads = [...known];
  if (client !== undefined) {
    workloads.push({ principalId: client.principalId, tenantId: client.tenantId });
  }
  return workloads;
};

/** The settings of Customer Context's process for the two transports of the enrollment; none in a world that does not enroll. */
export const enrollmentEnvironment = (
  option: EnrollmentOption | undefined,
  client: CoreIdentityClient | undefined,
  coreIdentityBaseUrl: string,
) =>
  option === undefined || client === undefined
    ? {}
    : {
        COMMERCE_CORE_IDENTITY_BASE_URL: coreIdentityBaseUrl,
        // Only this Tenant enrolls. The identity workload holds no Party authority: those calls use module delegation.
        COMMERCE_TENANT_CREDENTIALS: JSON.stringify({
          [client.tenantId]: { coreIdentityApiKey: client.secret, gatewayApiKey: client.secret },
        }),
        NODE_EXTRA_CA_CERTS: option.mailCertificateFile,
      };
