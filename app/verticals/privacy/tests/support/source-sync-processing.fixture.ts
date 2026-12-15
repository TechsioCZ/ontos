import type { OperationalScope } from '@app/core-runtime';
import { scriptedPgClientLayer, testSqlConnection } from '@app/core-runtime/testing/scripted-pg-client';
import { NodeCrypto } from '@effect/platform-node';
import { ConfigProvider, Effect, Layer } from 'effect';
import { expect } from 'effect-rstest';
import { Reactivity } from 'effect/reactivity';
import type { SourceSyncProcessingPolicy } from '@app/privacy-contracts/domain/source-sync-processing-policy';

export const makeSourceSyncProcessingFixture = (
  scope: OperationalScope,
  at: string,
  policy: SourceSyncProcessingPolicy,
) => {
  const statements: { readonly parameters: readonly unknown[]; readonly sql: string }[] = [];
  const connection = testSqlConnection((sql, parameters) => {
    statements.push({ parameters, sql });
    if (/^(?:begin|commit|rollback|savepoint|release savepoint)\b/iu.test(sql.trim())) {
      return Effect.succeed([]);
    }
    if (sql.includes('current_user')) {
      return Effect.succeed([
        {
          legal_entity_id: scope.legalEntityId,
          operation_at: new Date(at),
          role: 'ontos_runtime',
          tenant_id: scope.tenantId,
        },
      ]);
    }
    if (sql.includes('demo_source_processing_policies')) {
      return Effect.succeed([{ record: policy }]);
    }
    // A request the sync policy does not answer falls back to the route's standing authorizations: none are recorded.
    if (sql.startsWith('select ') && sql.includes('"source_processing_authorizations"')) {
      return Effect.succeed([]);
    }
    if (sql.startsWith('select ') && sql.includes('anti_resurrection_protections')) {
      return Effect.succeed([]);
    }
    // A non-matching sync policy falls back to the scoped route ledger, which has no grant here.
    if (
      sql ===
      'select "authorization_record" from "privacy"."source_processing_authorizations" where (("privacy"."source_processing_authorizations"."tenant_id" = $1) and ("privacy"."source_processing_authorizations"."legal_entity_id" = $2) and ("privacy"."source_processing_authorizations"."source_issuer" = $3) and ("privacy"."source_processing_authorizations"."source_namespace" = $4) and ("privacy"."source_processing_authorizations"."source_route_ref" = $5))'
    ) {
      expect(parameters).toEqual([
        scope.tenantId,
        scope.legalEntityId,
        policy.issuer,
        policy.namespace,
        policy.customerRouteId,
      ]);
      return Effect.succeed([]);
    }
    return Effect.die('Unexpected SQL in readonly sourceSync-policy fixture');
  });
  const layer = Layer.mergeAll(
    scriptedPgClientLayer(Effect.succeed(connection)).pipe(Layer.provide(Reactivity.layer)),
    NodeCrypto.layer,
    ConfigProvider.layer(
      ConfigProvider.fromUnknown({
        ONTOS_PRIVACY_SOURCE_SYNC_PROCESSING_ENABLED: true,
        ULTRAMODERN_DEPLOYMENT_ENVIRONMENT: 'stage',
      }),
    ),
  );
  return { layer, statements };
};
