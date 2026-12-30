import {
  LegalEntityContext,
  PrincipalResolver,
  TenantModuleStateService,
  recoverSqlTransactionError,
  tenantStatesAllowingAccess,
} from '@app/core-runtime';
import type { PrincipalResolutionError } from '@app/core-runtime';
import { AccessWorkloadBindingSource } from '@app/core-runtime/access/enforcement';
import { PrincipalIdSchema, TenantIdSchema } from '@app/core-runtime/access/ids';
import { CoreDatabase } from '@app/core-runtime/db/client';
import { STOREFRONT_API_AUDIENCE, STOREFRONT_CLIENT_WORKLOAD_KEY } from '@app/shared-contracts';
import { eq, sql } from 'drizzle-orm';
import { DateTime, Effect, Layer, Match, Schema } from 'effect';

import { ShellInstalledModuleCatalog } from '../../modules/installed-module-catalog.ts';
import { AuthDatabase } from '../db/client.ts';
import { apikey } from '../db/schema.ts';
import {
  StorefrontClientAdmission,
  storefrontClientAdmissionOf,
  storefrontClientRefused,
  storefrontClientUnavailable,
} from './admission.ts';
import type { StorefrontClientPorts } from './admission.ts';
import { StorefrontClientRegistryBinding, registryBindingOf } from './registry-binding.ts';

const credentialResolutionFailure = (error: PrincipalResolutionError) =>
  Match.value(error).pipe(
    Match.tags({
      PrincipalBindingAmbiguousError: () => storefrontClientRefused('credential'),
      PrincipalBindingInactiveError: () => storefrontClientRefused('credential'),
      PrincipalBindingMissingError: () => storefrontClientRefused('credential'),
      PrincipalInactiveError: () => storefrontClientRefused('principal'),
      PrincipalResolverUnavailableError: storefrontClientUnavailable,
      TenantInactiveError: () => storefrontClientRefused('principal'),
    }),
    Match.exhaustive,
  );

const workloadRowsSchema = Schema.Array(Schema.Struct({ status: Schema.String }));
const notActive = () => Effect.succeed(false);

/** The Current facts, read from Core, Shell authentication and the installed release. */
export const StorefrontClientAdmissionLive = Layer.effect(
  StorefrontClientAdmission,
  Effect.gen(function* storefrontClientAdmission() {
    const core = yield* CoreDatabase;
    const authentication = yield* AuthDatabase;
    const resolver = yield* PrincipalResolver;
    const companies = yield* LegalEntityContext;
    const moduleStates = yield* TenantModuleStateService;
    const catalog = yield* ShellInstalledModuleCatalog;
    const registry = yield* StorefrontClientRegistryBinding;
    const workloads = yield* AccessWorkloadBindingSource;

    const workload: StorefrontClientPorts['workload'] = Effect.fn('StorefrontClientAdmission.workload')(
      function* workload({ principalId, tenantId }) {
        const rows = yield* core.executor
          .transaction(
            Effect.fn('StorefrontClientAdmission.readWorkload')(function* readWorkload(transaction) {
              yield* transaction.execute(
                sql`select set_config('ontos.tenant_id', ${tenantId}, true), set_config('ontos.legal_entity_id', '', true)`,
                'objects',
              );
              return yield* transaction.execute(
                sql`
              select status from core.access_workload_bindings
              where tenant_id = ${tenantId}::uuid and principal_id = ${principalId}::uuid
                and workload_key = ${STOREFRONT_CLIENT_WORKLOAD_KEY}
            `,
                'objects',
              );
            }),
          )
          .pipe(
            recoverSqlTransactionError,
            Effect.flatMap((result) => Schema.decodeUnknownEffect(workloadRowsSchema)(result)),
            Effect.mapError(storefrontClientUnavailable),
          );
        return { active: rows.some(({ status }) => status === 'active'), held: rows.length > 0 };
      },
    );

    return storefrontClientAdmissionOf({
      binding: registryBindingOf({ read: registry.read, workload }),
      companyActive: (tenantId, legalEntityId) =>
        companies.validateSelection(tenantId, legalEntityId).pipe(
          Effect.as(true),
          Effect.catchTags({
            LegalEntityContextAmbiguousError: notActive,
            LegalEntityContextInactiveError: notActive,
            LegalEntityContextInvalidError: notActive,
            LegalEntityContextMissingError: notActive,
            LegalEntityContextUnavailableError: (error) => error.pipe(storefrontClientUnavailable, Effect.fail),
          }),
        ),
      credential: Effect.fn('StorefrontClientAdmission.credential')(function* credential(providerKeyId, now) {
        // The key and the Principal it is bound to are separate stores: both are read at once, the key judged first.
        const [keys, identity] = yield* Effect.all(
          [
            Effect.exit(
              authentication.executor
                .select({ enabled: apikey.enabled, expiresAt: apikey.expiresAt })
                .from(apikey)
                .where(eq(apikey.id, providerKeyId))
                .limit(1)
                .pipe(recoverSqlTransactionError, Effect.mapError(storefrontClientUnavailable)),
            ),
            Effect.exit(
              resolver.resolveBetterAuthApiKey(providerKeyId).pipe(Effect.mapError(credentialResolutionFailure)),
            ),
          ],
          { concurrency: 2 },
        );
        const [key] = yield* keys;
        if (
          key === undefined ||
          key.enabled !== true ||
          (key.expiresAt !== null && DateTime.toEpochMillis(DateTime.makeUnsafe(key.expiresAt)) <= now * 1000)
        ) {
          return yield* storefrontClientRefused('credential');
        }
        return yield* identity;
      }),
      edgeModuleReadable: Effect.fn('StorefrontClientAdmission.edgeModule')(function* edgeModuleReadable(tenantId) {
        const installed = yield* catalog.load.pipe(Effect.mapError(storefrontClientUnavailable));
        const edge = installed.contracts.find((contract) => contract.deployment.appId === STOREFRONT_API_AUDIENCE);
        if (edge === undefined) {
          return yield* storefrontClientUnavailable();
        }
        const moduleKey = edge.manifest.module.id;
        const states = yield* moduleStates
          .getTenantModuleStates(tenantId, [moduleKey])
          .pipe(Effect.mapError(storefrontClientUnavailable));
        const readable = new Set(tenantStatesAllowingAccess('read'));
        return states.some((state) => state.moduleKey === moduleKey && readable.has(state.state));
      }),
      workload,
      workloadActive: ({ principalId, tenantId }, legalEntityId) =>
        workloads
          .readWorkloadAuthority({
            principalId: PrincipalIdSchema.make(principalId),
            scope: { authMethod: 'api_key', correlationId: '', legalEntityId, principalId, tenantId },
            tenantId: TenantIdSchema.make(tenantId),
          })
          .pipe(
            Effect.map(({ workloadKeys }) => workloadKeys.has(STOREFRONT_CLIENT_WORKLOAD_KEY)),
            Effect.mapError(storefrontClientUnavailable),
          ),
    });
  }),
);
