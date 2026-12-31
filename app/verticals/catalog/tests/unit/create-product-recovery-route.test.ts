import { randomUUID } from 'node:crypto';

import {
  ActionAlreadyCommitted,
  ActionRuntime,
  GatewayAssertionRedemptionService,
  ReadHandlerUnavailable,
  ReadRuntime,
} from '@app/core-runtime';
import { GATEWAY_ASSERTION_TTL_SECONDS } from '@app/shared-contracts';
import type { ActionRuntimeService, ReadRuntimeService } from '@app/core-runtime';
import { ActiveApplicationCompositionSnapshotSchema } from '@app/core-runtime/modules/active-application-composition';
import { ActiveApplicationCompositionSource } from '@app/core-runtime/testing/application-composition-source';
import { makeApplicationCompositionSnapshotFixture } from '@app/core-runtime/testing/module-contract';
import { defineEffectBff } from '@modern-js/bff-effect/effect-edge';
import { Clock, ConfigProvider, Context, Effect, Layer, Schema, Tracer } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { expect, it } from 'effect-rstest';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';

import { makeCatalogApiRuntime } from '../../api/index.ts';
import { CatalogItemSavepoints } from '../../src/services/catalog-item-savepoints.service.ts';
import { ultramodernApiMarker } from '../../shared/ultramodern-build.ts';
import { makeRootOwnerApprovals } from '../support/root-owner-approvals.ts';

const principal = {
  authBindingId: '66666666-6666-4666-8666-666666666666',
  authContextRef: 'better-auth-session:catalog-recovery-route-test',
  authMethod: 'session',
  principalId: '22222222-2222-4222-8222-222222222222',
  tenantId: '11111111-1111-4111-8111-111111111111',
} as const;
const invocationId = '33333333-3333-4333-8333-333333333333';

const traceId = '0123456789abcdef0123456789abcdef';
const parentSpanId = '0123456789abcdef';
const spanIdSchema = Schema.String.pipe(Schema.brand('OtlpSpanId'));
const traceIdSchema = Schema.String.pipe(Schema.brand('OtlpTraceId'));
const span = Schema.Struct({
  name: Schema.String,
  parentSpanId: Schema.optional(spanIdSchema),
  spanId: spanIdSchema,
  traceId: traceIdSchema,
});
const traceBatch = Schema.fromJsonString(
  Schema.Struct({
    resourceSpans: Schema.Array(
      Schema.Struct({
        scopeSpans: Schema.Array(Schema.Struct({ spans: Schema.Array(span) })),
      }),
    ),
  }),
);

// Like a SQL client, this redemption double captures the tracer when the handler dependencies are built.
const redemption = Layer.effect(
  GatewayAssertionRedemptionService,
  Tracer.Tracer.pipe(
    Effect.map((tracer) => ({
      consume: () => Effect.void.pipe(Effect.withSpan('sql.transaction'), Effect.withTracer(tracer)),
    })),
  ),
);

it.live('keeps authenticated recovery and its redemption transaction on the incoming HTTP trace', () =>
  Effect.gen(function* invokeRecoveryRoute() {
    const compositionSnapshot = yield* makeApplicationCompositionSnapshotFixture(
      ['catalog'],
      ultramodernApiMarker.buildMarker,
    );
    const compositionDocument = yield* Schema.encodeEffect(
      Schema.fromJsonString(ActiveApplicationCompositionSnapshotSchema),
    )(compositionSnapshot);
    const ownerApprovals = yield* makeRootOwnerApprovals(compositionSnapshot, {
      ...principal,
      correlationId: 'catalog-recovery-route-proof',
    });
    const issuer = 'https://shell.catalog-recovery-route.test';
    const { privateKey, publicKey } = yield* Effect.promise(() => generateKeyPair('Ed25519'));
    const publicJwk = {
      ...(yield* Effect.promise(() => exportJWK(publicKey))),
      alg: 'EdDSA',
      kid: 'catalog-recovery-route-test',
      use: 'sig',
    };
    const issuedAt = Math.floor((yield* Clock.currentTimeMillis) / 1000);
    const token = yield* Effect.promise(() =>
      new SignJWT({
        compositionRevision: compositionSnapshot.composition.revision,
        principal,
        targetBuildMarker: ultramodernApiMarker.buildMarker,
        ver: 1,
      })
        .setProtectedHeader({ alg: 'EdDSA', kid: 'catalog-recovery-route-test', typ: 'JWT' })
        .setIssuer(issuer)
        .setAudience('catalog')
        .setSubject(principal.principalId)
        .setIssuedAt(issuedAt)
        .setExpirationTime(issuedAt + GATEWAY_ASSERTION_TTL_SECONDS)
        .setJti(randomUUID())
        .sign(privateKey),
    );
    let readCalls = 0;
    const readRuntime: ReadRuntimeService = {
      runRead: () =>
        Effect.context().pipe(
          Effect.flatMap((context) => {
            expect(Context.getOrUndefined(context, ActionRuntime)).toBeDefined();
            readCalls += 1;
            return Effect.fail(
              new ReadHandlerUnavailable({
                code: 'read_handler_unavailable',
                reason: 'Route assembly proof stopped before persistence',
              }),
            );
          }),
        ),
    };
    const actionRuntime: ActionRuntimeService = {
      resolveActionCommit: () =>
        Effect.fail(
          new ActionAlreadyCommitted({ code: 'action_already_committed', invocationId, reason: 'committed' }),
        ),
      resolveActionExecution: () => Effect.die('Action execution recovery is outside this fixture'),
      runAction: () => Effect.die('unused'),
    };
    const assembled = makeCatalogApiRuntime(
      Layer.succeed(ReadRuntime, readRuntime),
      Layer.mergeAll(
        Layer.succeedContext(ownerApprovals),
        Layer.succeed(ActionRuntime, actionRuntime),
        Layer.succeed(CatalogItemSavepoints, { attemptEach: () => Effect.die('No bulk item expected') }),
        Layer.succeed(ActiveApplicationCompositionSource, { load: Effect.succeed(compositionDocument) }),
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({
            ONTOS_GATEWAY_ISSUER: issuer,
            ONTOS_GATEWAY_PUBLIC_JWKS: yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))({
              keys: [publicJwk],
            }),
          }),
        ),
      ),
      redemption,
    );
    const batches: string[] = [];
    const collector = Layer.succeed(FetchHttpClient.Fetch, async (_url, init) => {
      batches.push(await new Response(init?.body).text());
      return new Response(null, { status: 204 });
    });
    const config = ConfigProvider.layer(
      ConfigProvider.fromUnknown({
        ONTOS_MAPLE_ENDPOINT: 'https://collector.invalid',
        ONTOS_MAPLE_INGEST_KEY: 'synthetic',
      }),
    );
    const observed = defineEffectBff({
      ...assembled,
      layer: assembled.layer.pipe(Layer.provideMerge(Layer.mergeAll(config, collector))),
    });
    yield* Effect.scoped(
      Effect.gen(function* serveRecovery() {
        const runtime = yield* Effect.acquireRelease(
          Effect.sync(() => observed.createHandler()),
          (resource) => Effect.promise(() => resource.dispose()).pipe(Effect.orDie),
        );
        const recoveryPaths = [
          '/reads/create-product-recovery',
          '/reads/govern-variant-axes-recovery',
          '/reads/add-product-category-assignment-recovery',
        ] as const;
        for (const path of recoveryPaths) {
          const response = yield* Effect.promise(() =>
            runtime.handler(
              new Request(`http://localhost${path}`, {
                body: JSON.stringify({ invocationId }),
                headers: {
                  authorization: `Bearer ${token}`,
                  'content-type': 'application/json',
                  traceparent: `00-${traceId}-${parentSpanId}-01`,
                  'x-correlation-id': 'catalog-recovery-route-proof',
                },
                method: 'POST',
              }),
            ),
          );
          expect(response.status, path).toBe(503);
        }
        expect(readCalls).toBe(recoveryPaths.length);
      }),
    );
    const traces = yield* Effect.forEach(
      batches.filter((batch) => batch.includes('"resourceSpans"')),
      (batch) => Schema.decodeEffect(traceBatch)(batch),
    );
    const spans = traces.flatMap(({ resourceSpans }) =>
      resourceSpans.flatMap(({ scopeSpans }) => scopeSpans.flatMap((scope) => scope.spans)),
    );
    const servers = spans.filter(
      (item) => item.name === 'http.server' && item.traceId === traceId && item.parentSpanId === parentSpanId,
    );
    expect(servers).toHaveLength(readCalls);
    const byId = new Map(spans.filter((item) => item.traceId === traceId).map((item) => [item.spanId, item]));
    const transactions = spans.filter((item) => item.name === 'sql.transaction' && item.traceId === traceId);
    expect(transactions).toHaveLength(readCalls);
    const roots = transactions.map((transaction) => {
      let current = transaction;
      for (let depth = 0; depth < byId.size && current.parentSpanId !== undefined; depth += 1) {
        const parent = byId.get(current.parentSpanId);
        if (!parent) {
          break;
        }
        current = parent;
      }
      return current.spanId;
    });
    expect(new Set(roots)).toEqual(new Set(servers.map((server) => server.spanId)));
    const logs = batches.filter((batch) => batch.includes('"resourceLogs"')).join('');
    expect(logs.match(/ontos\.request\.completed/gu)).toHaveLength(readCalls);
    expect(logs).toContain('"catalog"');
    expect(batches.join('')).not.toContain(token);
  }),
);
