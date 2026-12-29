import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { defineDatabaseIdentityEnrollment } from '@app/core-runtime/db/database-identity-manifest';
import { installOperationalScope } from '@app/core-runtime/testing/actions';
import { NodeServices } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { Config, Effect, Option, Schema } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { expect, it } from 'effect-rstest';

import { symmyIntegrationRelations, symmyMediaAssets } from '../../src/db/schema.ts';
import { symmyMediaAssetStore } from '../../src/persistence/symmy-media-asset-store.ts';

const FIXTURE_DATABASE_IDENTITY_ENROLLMENT = defineDatabaseIdentityEnrollment([]);

const scopeOf = (tenantId: string): OperationalScope => ({
  ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
    authBindingId: crypto.randomUUID(),
    authContextRef: 'better-auth-api-key:internal-media-mapping-fixture',
    authMethod: 'api_key',
    principalId: crypto.randomUUID(),
    tenantId,
  }),
  audience: 'symmy-integration',
  correlationId: 'media-mapping-fixture',
});

/** Runs `run` in one committed transaction of the runtime role, scoped to the Tenant. */
const inTenant = <A, E>(tenantId: string, run: (transaction: ScopedTransactionExecutor) => Effect.Effect<A, E>) =>
  Config.Redacted('DATABASE_URL').pipe(
    Effect.flatMap((url) => PgClient.makeClient({ url })),
    Effect.flatMap((client) =>
      makeWithDefaults({ relations: symmyIntegrationRelations }).pipe(Effect.provideService(PgClient.PgClient, client)),
    ),
    Effect.flatMap((database) =>
      database.transaction((transaction) =>
        installOperationalScope(transaction, scopeOf(tenantId), FIXTURE_DATABASE_IDENTITY_ENROLLMENT).pipe(
          Effect.flatMap(run),
        ),
      ),
    ),
    Effect.scoped,
    Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make),
  );

it.layer(NodeServices.layer, { excludeTestServices: true })('Symmy media asset mapping', (suite) => {
  suite.effect(
    'keeps the first asset of a URL per Tenant and route, for the runtime role through its routines only',
    () =>
      Effect.gen(function* mapsUrls() {
        const tenantId = crypto.randomUUID();
        const otherTenantId = crypto.randomUUID();
        const routeId = crypto.randomUUID();
        const otherRouteId = crypto.randomUUID();
        const first = crypto.randomUUID();
        const second = crypto.randomUUID();
        const key = { routeId, urlDigest: 'a'.repeat(64) };
        const record = (assetId: string) => ({
          ...key,
          assetId,
          contentSha256: 'b'.repeat(64),
          url: 'https://www.akros.cz/data/a.jpg',
        });
        const find = (tenant: string, asked = key) =>
          inTenant(tenant, (transaction) => symmyMediaAssetStore(transaction).lookup(asked));

        expect(yield* find(tenantId)).toEqual(Option.none());
        expect(
          yield* inTenant(tenantId, (transaction) => symmyMediaAssetStore(transaction).record(record(first))),
        ).toBe(first);
        expect(
          yield* inTenant(tenantId, (transaction) => symmyMediaAssetStore(transaction).record(record(second))),
        ).toBe(first);
        expect(yield* find(tenantId)).toEqual(Option.some(first));
        expect(yield* find(tenantId, { ...key, routeId: otherRouteId })).toEqual(Option.none());
        expect(yield* find(otherTenantId)).toEqual(Option.none());

        const direct = yield* inTenant(tenantId, (transaction) => transaction.select().from(symmyMediaAssets)).pipe(
          Effect.flip,
        );
        expect(direct).toBeDefined();
      }),
  );
});
