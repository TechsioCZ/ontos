import { randomUUID } from 'node:crypto';
import path from 'node:path';

import { NodeHttpServer, NodeServices } from '@effect/platform-node';
import { and, eq } from 'drizzle-orm';
import { Context, DateTime, Effect, Layer, Result, Schema, Stream } from 'effect';
import { expect, it } from 'effect-rstest';
import { ChildProcess } from 'effect/process';

import {
  issueGatewayContextAssertion,
  makeGatewayIssuerLayer,
} from '../../apps/shell-super-app/api/auth/gateway-issuer.ts';
import { makeConsumerSigningKeys } from '../../apps/shell-super-app/tests/support/consumer-signing-keys.ts';
import { scopeGrantRegistrarLayer } from '../../apps/shell-super-app/tests/support/gateway-issuer-layer.ts';
import { HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http';
import { NetAddress } from 'effect/net';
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
import {
  communicationsHandoffRelayDecisions,
  invitationRelayDecisions,
  portalAuthRelayDecisions,
} from '../../packages/core-runtime/src/access/workloads/storefront-client-enrollment.ts';
import { activeCompositionRevision } from '../storefront-operator.mts';
import { GatewayContextRequestSchema, shellGatewayContextContract } from '../../packages/shared-contracts/src/index.ts';

/*
 * `pnpm communications:relay` run as an operator runs it (#2379): the real script, database and Shell issuer.
 * The key lookup, admission list and grant registrar are fixtures. No Storefront Registry is installed. It proves which set each subcommand writes, the
 * audit of who asked and why, and that a refused run writes nothing; the rules themselves are proved with the enrollment
 * in Core and the sets in `scripts/tests/communications-relay-workloads.test.mts`.
 */

const APP = path.resolve(import.meta.dirname, '../..');
const REASON = 'The Tenant sends its account e-mail through Communications';
const PORTAL_AUTH = 'portal-auth';
/** Each subcommand with the set it writes and the name its audit events carry. */
const RELAYS = [
  ['handoff', communicationsHandoffRelayDecisions.workloadKeys, 'communications-handoff-relay'],
  [PORTAL_AUTH, portalAuthRelayDecisions.workloadKeys, 'portal-auth-communication-relay'],
  ['invitation', invitationRelayDecisions.workloadKeys, 'invitation-communication-relay'],
] as const;
const sorted = (keys: readonly string[]) => keys.toSorted((left, right) => left.localeCompare(right));
const OWN_KEY = 'operator-of-the-tenant';
const FOREIGN_KEY = 'operator-of-another-tenant';

const fixture = Effect.gen(function* relayCommandFixture() {
  const connections = yield* loadDatabaseConnectionPair();
  const { executor } = yield* makeCoreDatabase(connections.admin, DATABASE_POOLS.operator);
  const tenantId = randomUUID();
  const foreignTenantId = randomUUID();
  const operatorPrincipalId = randomUUID();
  yield* executor.insert(tenants).values(
    [tenantId, foreignTenantId].map((id) => ({
      defaultLocale: 'en',
      name: 'Relay command tenant',
      slug: `relay-command-${id}`,
      status: 'active' as const,
      tenantId: id,
    })),
  );
  const principal = Effect.fn('RelayCommandTest.principal')(function* seedPrincipal(kind: PrincipalKind) {
    const principalId = randomUUID();
    yield* executor
      .insert(principals)
      .values({ displayName: 'FICTIONAL relay', kind, principalId, status: 'active', tenantId });
    return principalId;
  });

  // The command names the active composition to the Shell; a database that has none gets one for this run.
  const fixtureRevision = randomUUID().replaceAll('-', '').repeat(2);
  const inserted = yield* executor
    .insert(applicationCompositionAuthority)
    .values({
      phase: 'active',
      revision: fixtureRevision,
      subscriptionsJson: [],
      validUntil: DateTime.toDateUtc(DateTime.add(yield* DateTime.now, { hours: 1 })),
    })
    .onConflictDoNothing()
    .returning({ authorityKey: applicationCompositionAuthority.authorityKey });
  for (const { authorityKey } of inserted) {
    yield* Effect.addFinalizer(() =>
      executor
        .delete(applicationCompositionAuthority)
        .where(
          and(
            eq(applicationCompositionAuthority.authorityKey, authorityKey),
            eq(applicationCompositionAuthority.revision, fixtureRevision),
          ),
        )
        .pipe(Effect.orDie),
    );
  }
  const revision = yield* activeCompositionRevision(executor);
  const audiences = new Map([['shell-super-app', 'shell-build']]);
  const { configuration } = yield* makeConsumerSigningKeys('https://shell.example.test');
  const signer = yield* Layer.build(
    makeGatewayIssuerLayer({
      currentTimeSeconds: DateTime.now.pipe(Effect.map((now) => Math.floor(DateTime.toEpochMillis(now) / 1000))),
      generateJti: Effect.sync(randomUUID),
      loadAdmission: Effect.succeed({ audiences, revision }),
      loadConfig: Effect.succeed(configuration),
    }).pipe(Layer.provide(scopeGrantRegistrarLayer())),
  );

  const operatorTenants = new Map([
    [OWN_KEY, tenantId],
    [FOREIGN_KEY, foreignTenantId],
  ]);
  const shell = Context.get(yield* Layer.build(NodeHttpServer.layerTest), HttpServer.HttpServer);
  yield* shell.serve(
    HttpServerRequest.HttpServerRequest.use((request) =>
      Effect.gen(function* issueOperator() {
        const operatorTenant = operatorTenants.get(request.headers['x-api-key'] ?? '');
        if (
          new URL(request.url, 'http://shell.test').pathname !==
            shellGatewayContextContract.issueApiKeyGatewayContextPath ||
          operatorTenant === undefined
        ) {
          return HttpServerResponse.empty({ status: 401 });
        }
        const issued = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(GatewayContextRequestSchema))(
          yield* request.text,
        ).pipe(
          Effect.flatMap(({ audience, compositionRevision }) =>
            issueGatewayContextAssertion({
              audience,
              compositionRevision,
              principal: {
                authBindingId: randomUUID(),
                authContextRef: 'better-auth-api-key:operator',
                authMethod: 'api_key',
                principalId: operatorPrincipalId,
                tenantId: operatorTenant,
              },
            }),
          ),
          Effect.provide(signer),
          Effect.result,
        );
        return Result.isSuccess(issued)
          ? yield* HttpServerResponse.json(issued.success)
          : HttpServerResponse.empty({ status: 403 });
      }).pipe(Effect.orDie),
    ),
  );
  if (!NetAddress.isInetAddress(shell.address)) {
    return yield* Effect.die('Expected a loopback Shell listener');
  }
  const origin = `http://127.0.0.1:${shell.address.port}`;

  const run = Effect.fn('RelayCommandTest.run')(function* runCommand(
    subcommand: readonly [string, 'register' | 'revoke'],
    principalId: string,
    { flags = [], key = OWN_KEY }: { readonly flags?: readonly string[]; readonly key?: string } = {},
  ) {
    const child = yield* ChildProcess.make(
      'node',
      [
        'scripts/communications-relay.mts',
        ...subcommand,
        ...flags,
        '--tenant-id',
        tenantId,
        '--principal-id',
        principalId,
        '--shell-origin',
        origin,
        '--reason',
        REASON,
      ],
      {
        cwd: APP,
        env: { ONTOS_OPERATOR_API_KEY: key },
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
      .select({ eventType: auditEvents.eventType, evidence: auditEvents.evidenceJson })
      .from(auditEvents)
      .where(and(eq(auditEvents.tenantId, tenantId), eq(auditEvents.targetResourceId, principalId)))
      .orderBy(auditEvents.occurredAt);

  return { active, audiences, audited, operatorPrincipalId, principal, run };
});

it.layer(NodeServices.layer, { excludeTestServices: true })('communications relay command', (suite) => {
  suite.effect(
    'makes, repeats, ends and makes again each relay under the subcommand that names it, as the operator',
    () =>
      Effect.gen(function* eachRelay() {
        const world = yield* fixture;
        for (const [name, workloadKeys, subject] of RELAYS) {
          const relay = yield* world.principal('integration');

          const registered = yield* world.run([name, 'register'], relay);
          expect(registered, registered.output).toMatchObject({ exitCode: 0 });
          expect(registered.output).toContain(`Registered as ${world.operatorPrincipalId}`);
          expect(yield* world.active(relay)).toEqual(sorted(workloadKeys));

          const repeated = yield* world.run([name, 'register'], relay);
          expect(repeated).toMatchObject({ exitCode: 0 });
          expect(repeated.output).toContain('Core workloads changed now: none');
          expect(yield* world.audited(relay)).toHaveLength(1);

          expect(yield* world.run([name, 'revoke'], relay)).toMatchObject({ exitCode: 0 });
          expect(yield* world.active(relay)).toEqual([]);
          const unconfirmed = yield* world.run([name, 'register'], relay);
          expect(unconfirmed.exitCode).not.toBe(0);
          expect(unconfirmed.output).toContain('Confirm with --rebind-revoked');
          expect(yield* world.run([name, 'register'], relay, { flags: ['--rebind-revoked'] })).toMatchObject({
            exitCode: 0,
          });
          expect(yield* world.active(relay)).toEqual(sorted(workloadKeys));

          const events = yield* world.audited(relay);
          expect(events.map(({ eventType }) => eventType)).toEqual(
            ['registered', 'revoked', 'registered'].map((verb) => `core.identity.${subject}-workloads.${verb}`),
          );
          for (const { evidence } of events) {
            expect(evidence).toMatchObject({ operator: world.operatorPrincipalId, reason: REASON });
            expect(evidence).toHaveProperty('databaseSessionUser');
          }
        }
      }),
  );

  suite.effect('writes nothing for a person, an operator of another Tenant, an unknown key or the wrong relay', () =>
    Effect.gen(function* refuses() {
      const world = yield* fixture;
      const person = yield* world.principal('human');
      const fresh = yield* world.principal('integration');
      const portalAuth = yield* world.principal('integration');
      expect(yield* world.run([PORTAL_AUTH, 'register'], portalAuth)).toMatchObject({ exitCode: 0 });
      const everyone = [person, fresh, portalAuth];
      const stateOf = (principalId: string) => Effect.all([world.active(principalId), world.audited(principalId)]);
      const before = yield* Effect.forEach(everyone, (principalId) => stateOf(principalId), { concurrency: 1 });

      for (const [subcommand, principalId, key, why] of [
        [['handoff', 'register'], person, OWN_KEY, 'This enrollment takes an integration Principal'],
        [['handoff', 'register'], fresh, FOREIGN_KEY, 'belongs to another Tenant'],
        [['handoff', 'register'], fresh, 'not-an-operator-key', 'The Shell refused the operator’s API key'],
        [[PORTAL_AUTH, 'revoke'], portalAuth, FOREIGN_KEY, 'belongs to another Tenant'],
        [['handoff', 'register'], portalAuth, OWN_KEY, 'is or was another Communications relay'],
        [['handoff', 'revoke'], portalAuth, OWN_KEY, 'nothing is revoked'],
        [['invitation', 'revoke'], portalAuth, OWN_KEY, 'nothing is revoked'],
      ] as const) {
        const refused = yield* world.run(subcommand, principalId, { key });
        expect(refused.exitCode).not.toBe(0);
        expect(refused.output).toContain(why);
      }

      expect(
        (yield* world.run(['handoff', 'register'], fresh, { flags: ['--workload', 'arbitrary'] })).exitCode,
      ).not.toBe(0);
      world.audiences.clear();
      for (const [command, target] of [
        ['register', fresh],
        ['revoke', portalAuth],
      ] as const) {
        const refused = yield* world.run([PORTAL_AUTH, command], target);
        expect(refused.exitCode).not.toBe(0);
        expect(refused.output).toContain('The Shell refused');
      }
      expect(yield* Effect.forEach(everyone, (principalId) => stateOf(principalId), { concurrency: 1 })).toEqual(
        before,
      );
    }),
  );
});
