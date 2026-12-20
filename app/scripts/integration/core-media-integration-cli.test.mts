import { randomUUID } from 'node:crypto';
import path from 'node:path';

import { NodeServices } from '@effect/platform-node';
import { and, eq } from 'drizzle-orm';
import { DateTime, Effect, Stream } from 'effect';
import { expect, it } from 'effect-rstest';
import { ChildProcess } from 'effect/process';

import { startNativeHttpServer } from '../../apps/shell-super-app/tests/support/native-http-server.ts';
import { DATABASE_POOLS, makeCoreDatabase } from '../../packages/core-runtime/src/db/client.ts';
import { loadDatabaseConnectionPair } from '../../packages/core-runtime/src/db/config.ts';
import {
  accessWorkloadBindings,
  applicationCompositionAuthority,
  auditEvents,
  principals,
  tenants,
} from '../../packages/core-runtime/src/db/schema.ts';
import type { PrincipalKind } from '../../packages/core-runtime/src/db/schema.ts';
import { shellGatewayContextContract } from '../../packages/shared-contracts/src/index.ts';

/*
 * `pnpm core-media:integration` run as an operator runs it: the real script over the real database, with a stand-in for
 * the Shell that answers who an operator key belongs to. It proves which workload each subcommand writes and that a
 * refused run writes nothing; the rules themselves are proved with the enrollment in Core.
 */

const APP = path.resolve(import.meta.dirname, '../..');
const INGEST = 'core.media.ingest';
const OWN_METADATA = 'core.media.own-upload-metadata';
const OWN_KEY = 'operator-of-the-tenant';
const FOREIGN_KEY = 'operator-of-another-tenant';

const fixture = Effect.gen(function* coreMediaCommandFixture() {
  const connections = yield* loadDatabaseConnectionPair();
  const { executor } = yield* makeCoreDatabase(connections.admin, DATABASE_POOLS.operator);
  const tenantId = randomUUID();
  const foreignTenantId = randomUUID();
  const operatorPrincipalId = randomUUID();
  yield* executor.insert(tenants).values(
    [tenantId, foreignTenantId].map((id) => ({
      defaultLocale: 'en',
      name: 'Core Media command tenant',
      slug: `core-media-command-${id}`,
      status: 'active' as const,
      tenantId: id,
    })),
  );
  const principal = Effect.fn('CoreMediaCommandTest.principal')(function* seedPrincipal(kind: PrincipalKind) {
    const principalId = randomUUID();
    yield* executor
      .insert(principals)
      .values({ displayName: 'Core Media machine', kind, principalId, status: 'active', tenantId });
    return principalId;
  });

  // The command names the active composition to the Shell; a database that has none gets one for this run.
  const inserted = yield* executor
    .insert(applicationCompositionAuthority)
    .values({
      phase: 'active',
      revision: 'c'.repeat(64),
      subscriptionsJson: [],
      validUntil: DateTime.toDateUtc(DateTime.add(yield* DateTime.now, { hours: 1 })),
    })
    .onConflictDoNothing()
    .returning({ authorityKey: applicationCompositionAuthority.authorityKey });
  if (inserted.length > 0) {
    yield* Effect.addFinalizer(() => executor.delete(applicationCompositionAuthority).pipe(Effect.orDie));
  }

  const operatorTenants = new Map([
    [OWN_KEY, tenantId],
    [FOREIGN_KEY, foreignTenantId],
  ]);
  const shell = yield* startNativeHttpServer(async (request) => {
    const operatorTenant = operatorTenants.get(request.headers.get('x-api-key') ?? '');
    if (
      new URL(request.url).pathname !== shellGatewayContextContract.issueApiKeyGatewayContextPath ||
      operatorTenant === undefined
    ) {
      return new Response(null, { status: 401 });
    }
    const claims = JSON.stringify({ principal: { principalId: operatorPrincipalId, tenantId: operatorTenant } });
    return Response.json({
      apiBaseUrl: '/shell-super-app-api/module-api/storefront-registry',
      compositionRevision: 'c'.repeat(64),
      expiresAt: 1_900_000_000,
      token: `e30.${Buffer.from(claims, 'utf-8').toString('base64url')}.signature`,
    });
  });

  const run = Effect.fn('CoreMediaCommandTest.run')(function* runCommand(
    subcommand: readonly [string, 'register' | 'revoke'],
    principalId: string,
    key?: string,
  ) {
    const child = yield* ChildProcess.make(
      'node',
      [
        'scripts/core-media-integration.mts',
        ...subcommand,
        '--tenant-id',
        tenantId,
        '--principal-id',
        principalId,
        '--shell-origin',
        shell.origin,
        '--reason',
        'The ERP sends product pictures',
      ],
      {
        cwd: APP,
        env: { ONTOS_OPERATOR_API_KEY: key ?? OWN_KEY },
        extendEnv: true,
        stderr: 'pipe',
        stdin: 'ignore',
        stdout: 'pipe',
      },
    );
    const [exitCode, stdout, stderr] = yield* Effect.all(
      [
        child.exitCode,
        child.stdout.pipe(Stream.decodeText(), Stream.mkString),
        child.stderr.pipe(Stream.decodeText(), Stream.mkString),
      ],
      { concurrency: 3 },
    );
    return { exitCode: Number(exitCode), output: `${stdout}\n${stderr}` };
  });
  const active = (principalId: string) =>
    executor
      .select({ workloadKey: accessWorkloadBindings.workloadKey })
      .from(accessWorkloadBindings)
      .where(
        and(
          eq(accessWorkloadBindings.tenantId, tenantId),
          eq(accessWorkloadBindings.principalId, principalId),
          eq(accessWorkloadBindings.status, 'active'),
        ),
      )
      .pipe(
        Effect.map((rows) =>
          rows.map(({ workloadKey }) => workloadKey).toSorted((left, right) => left.localeCompare(right)),
        ),
      );
  const audited = (principalId: string) =>
    executor
      .select({ evidence: auditEvents.evidenceJson })
      .from(auditEvents)
      .where(and(eq(auditEvents.tenantId, tenantId), eq(auditEvents.targetResourceId, principalId)));

  return { active, audited, operatorPrincipalId, principal, run };
});

it.layer(NodeServices.layer, { excludeTestServices: true })('core media integration command', (suite) => {
  suite.effect('grants and ends each workload under the subcommand that names it, as the operator', () =>
    Effect.gen(function* grantsSeparately() {
      const world = yield* fixture;
      const machine = yield* world.principal('integration');

      const uploaded = yield* world.run(['ingest', 'register'], machine);
      expect(uploaded).toMatchObject({ exitCode: 0 });
      expect(uploaded.output).toContain(`Registered as ${world.operatorPrincipalId}`);
      expect(yield* world.active(machine)).toEqual([INGEST]);

      expect(yield* world.run(['own-upload-metadata', 'register'], machine)).toMatchObject({ exitCode: 0 });
      expect(yield* world.active(machine)).toEqual([INGEST, OWN_METADATA]);

      expect(yield* world.run(['ingest', 'revoke'], machine)).toMatchObject({ exitCode: 0 });
      expect(yield* world.active(machine)).toEqual([OWN_METADATA]);

      expect(yield* world.run(['own-upload-metadata', 'revoke'], machine)).toMatchObject({ exitCode: 0 });
      expect(yield* world.active(machine)).toEqual([]);

      const events = yield* world.audited(machine);
      expect(events).toHaveLength(4);
      for (const { evidence } of events) {
        expect(evidence).toMatchObject({ operator: world.operatorPrincipalId });
      }
    }),
  );

  suite.effect('writes nothing for a person, an operator of another Tenant or an unknown key', () =>
    Effect.gen(function* refuses() {
      const world = yield* fixture;
      const person = yield* world.principal('human');
      const machine = yield* world.principal('service');

      for (const [principalId, key, why] of [
        [person, OWN_KEY, 'This enrollment takes an integration or a service Principal'],
        [machine, FOREIGN_KEY, 'belongs to another Tenant'],
        [machine, 'not-an-operator-key', 'The Shell refused the operator’s API key'],
      ] as const) {
        const refused = yield* world.run(['ingest', 'register'], principalId, key);
        expect(refused.exitCode).not.toBe(0);
        expect(refused.output).toContain(why);
        expect(yield* world.active(principalId)).toEqual([]);
        expect(yield* world.audited(principalId)).toEqual([]);
      }
    }),
  );
});
