import { and, eq, sql } from 'drizzle-orm';
import { DateTime, Effect, Schema } from 'effect';

import { stableUuid } from '../access/catalog/stable-id.ts';
import { PrincipalIdSchema, TenantIdSchema } from '../access/ids.ts';
import { WorkloadKeySchema } from '../authorization/access-declaration.ts';

import { writeWorkloadBindings } from '../access/workloads/binding-store.ts';
import { AccessWorkloadBindingIdSchema } from '../access/workloads/store.ts';
import type { OperationalScope } from '../operations/context.ts';
import { CoreDatabase } from '../db/client.ts';
import { principalAuthBindings, principals, tenants } from '../db/schema.ts';
import { STOREFRONT_OAUTH_AUTHENTICATION_NAMESPACE_ID } from './staff-authentication-namespace.ts';

const namespace = STOREFRONT_OAUTH_AUTHENTICATION_NAMESPACE_ID;
const provider = 'better_auth';
const subjectType = 'oauth_client';
export const STOREFRONT_GUEST_DISCOVERY_WORKLOAD = 'commerce.storefront.guest-discovery';

export class StorefrontOAuthBindingError extends Schema.TaggedError<StorefrontOAuthBindingError>()(
  'StorefrontOAuthBindingError',
  { cause: Schema.optionalKey(Schema.Defect()), reason: Schema.Literals(['ineligible', 'unavailable']) },
) {}

export { resolveStorefrontOAuthClient } from './principal-resolver.ts';

/** Bind a native provider registration to an existing active tenant-local service Principal. */
export const bindStorefrontOAuthClient = Effect.fn('Core.bindStorefrontOAuthClient')(
  function* bindStorefrontOAuthClient(input: {
    readonly operatorScope: OperationalScope;
    readonly principalId: string;
    readonly providerSubjectId: string;
  }) {
    const { executor } = yield* CoreDatabase;
    const { tenantId } = input.operatorScope;
    const created = yield* executor
      .insert(principalAuthBindings)
      .select(
        executor
          .select({
            authenticationNamespaceId: sql<string>`${namespace}::text`.as('authentication_namespace_id'),
            principalId: principals.principalId,
            provider: sql<string>`${provider}::text`.as('provider'),
            providerSubjectId: sql<string>`${input.providerSubjectId}::text`.as('provider_subject_id'),
            status: sql<'active'>`'active'::text`.as('status'),
            subjectType: sql<typeof subjectType>`${subjectType}::text`.as('subject_type'),
            tenantId: principals.tenantId,
          })
          .from(principals)
          .innerJoin(tenants, eq(tenants.tenantId, principals.tenantId))
          .where(
            and(
              eq(principals.tenantId, tenantId),
              eq(principals.principalId, input.principalId),
              eq(principals.kind, 'service'),
              eq(principals.status, 'active'),
              eq(tenants.status, 'active'),
            ),
          ),
      )
      .onConflictDoNothing()
      .returning({ authBindingId: principalAuthBindings.principalAuthBindingId })
      .pipe(Effect.mapError((cause) => new StorefrontOAuthBindingError({ cause, reason: 'unavailable' })));
    const [binding] = created;
    if (binding === undefined) {
      return yield* new StorefrontOAuthBindingError({ reason: 'ineligible' });
    }
    const pin = `${tenantId}:${input.principalId}:${STOREFRONT_GUEST_DISCOVERY_WORKLOAD}`;
    yield* writeWorkloadBindings({ executor }, input.operatorScope, {
      bindings: [
        {
          bindingId: AccessWorkloadBindingIdSchema.make(stableUuid(`storefront-oauth:binding:${pin}`)),
          createdAt: yield* DateTime.nowAsDate,
          incarnation: AccessWorkloadBindingIdSchema.make(stableUuid(`storefront-oauth:incarnation:${pin}`)),
          principalId: PrincipalIdSchema.make(input.principalId),
          tenantId: TenantIdSchema.make(tenantId),
          workloadKey: WorkloadKeySchema.make(STOREFRONT_GUEST_DISCOVERY_WORKLOAD),
        },
      ],
    }).pipe(Effect.mapError((cause) => new StorefrontOAuthBindingError({ cause, reason: 'unavailable' })));
    return binding;
  },
);

export const loadStorefrontOAuthClientForAdministration = Effect.fn('Core.loadStorefrontOAuthClientForAdministration')(
  function* loadStorefrontOAuthClientForAdministration(input: {
    readonly clientId: string;
    readonly tenantId: string;
  }) {
    const { executor } = yield* CoreDatabase;
    const [binding] = yield* executor
      .select({
        authBindingId: principalAuthBindings.principalAuthBindingId,
        principalId: principalAuthBindings.principalId,
        status: principalAuthBindings.status,
      })
      .from(principalAuthBindings)
      .where(
        and(
          eq(principalAuthBindings.tenantId, input.tenantId),
          eq(principalAuthBindings.provider, provider),
          eq(principalAuthBindings.authenticationNamespaceId, namespace),
          eq(principalAuthBindings.subjectType, subjectType),
          eq(principalAuthBindings.providerSubjectId, input.clientId),
        ),
      )
      .limit(1)
      .pipe(Effect.mapError((cause) => new StorefrontOAuthBindingError({ cause, reason: 'unavailable' })));
    if (binding === undefined) {
      return yield* new StorefrontOAuthBindingError({ reason: 'ineligible' });
    }
    return binding;
  },
);

/** A successful replacement owns the only active-to-revoked transition of its predecessor. */
export const revokeStorefrontOAuthClientBinding = Effect.fn('Core.revokeStorefrontOAuthClientBinding')(
  function* revokeStorefrontOAuthClientBinding(input: { readonly authBindingId: string; readonly tenantId: string }) {
    const { executor } = yield* CoreDatabase;
    const now = yield* DateTime.nowAsDate;
    const changed = yield* executor
      .update(principalAuthBindings)
      .set({
        bindingRevision: sql`${principalAuthBindings.bindingRevision} + 1`,
        revokedAt: now,
        status: 'revoked',
        updatedAt: now,
      })
      .where(
        and(
          eq(principalAuthBindings.tenantId, input.tenantId),
          eq(principalAuthBindings.principalAuthBindingId, input.authBindingId),
          eq(principalAuthBindings.authenticationNamespaceId, namespace),
          eq(principalAuthBindings.provider, provider),
          eq(principalAuthBindings.subjectType, subjectType),
          eq(principalAuthBindings.status, 'active'),
        ),
      )
      .returning({ authBindingId: principalAuthBindings.principalAuthBindingId })
      .pipe(Effect.mapError((cause) => new StorefrontOAuthBindingError({ cause, reason: 'unavailable' })));
    return changed.length === 1;
  },
);
