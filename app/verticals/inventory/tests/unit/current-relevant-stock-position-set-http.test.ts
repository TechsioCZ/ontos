import { parse } from 'libpg-query';
import { inventoryRegistration } from '../../vertical.registration.ts';
import {
  ActionRuntime,
  ActiveApplicationCompositionService,
  bindLiveAccessGate,
  GatewayAssertionRedemptionService,
  ReadHandlerUnavailable,
  ReadRuntime,
  makeActiveApplicationCompositionService,
} from '@app/core-runtime';
import { GATEWAY_ASSERTION_TTL_SECONDS } from '@app/shared-contracts';
import type { ActionRuntimeService } from '@app/core-runtime';
import { makeOwnerActionApprovalsLive } from '@app/core-runtime/access/approvals/owner-runtime';
import { makeTestAccessGateLayers, testAccessSpecOf } from '@app/core-runtime/testing/access-gate';
import { makeGovernedReadHttpHandler } from '@app/core-runtime/http/governed-read';
import { ActiveApplicationCompositionSnapshotSchema } from '@app/core-runtime/modules/active-application-composition';
import { makeApplicationCompositionSnapshotFixture } from '@app/core-runtime/testing/module-contract';
import { ActiveApplicationCompositionSource } from '@app/core-runtime/testing/application-composition-source';
import { makeReadTestHarness } from '@app/core-runtime/testing/reads';
import { executeCurrentRelevantStockPositionSetWithAuthorization } from '@app/inventory/api/client';
import { RequestSchemaProblemSchema } from '@app/shared-contracts/problem-details';
import { makeGovernedReadProblems } from '@app/shared-contracts/server/effect-bff-runtime';
import { RequestSchemaProblemLive } from '@app/shared-contracts/server/http-error-seam';
import { NodeCrypto } from '@effect/platform-node';
import { HttpApiBuilder, HttpRouter, HttpServer } from '@modern-js/bff-effect/effect-edge';
import { DateTime, ConfigProvider, Context, Effect, Layer, Result, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { describe, expect, it } from 'effect-rstest';
import { FetchHttpClient } from 'effect/http';
import { ConnectionError, SqlError } from 'effect/sql/SqlError';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';

import { makeInventoryApiRuntime } from '../../api/index.ts';
import {
  CurrentRelevantStockPositionSetApi,
  CurrentRelevantStockPositionSetAuthenticationProblemSchema,
  CurrentRelevantStockPositionSetForbiddenProblemSchema,
  CurrentRelevantStockPositionSetInternalProblemSchema,
  CurrentRelevantStockPositionSetInvalidProblemSchema,
  CurrentRelevantStockPositionSetNotFoundProblemSchema,
  CurrentRelevantStockPositionSetPolicyConflictProblemSchema,
  CurrentRelevantStockPositionSetPolicyProblemSchema,
  CurrentRelevantStockPositionSetUnavailableProblemSchema,
} from '../../shared/apis/current-relevant-stock-position-set.ts';
import { currentRelevantStockPositionSetRead } from '../../src/api/current-relevant-stock-position-set.read.ts';
import { ultramodernApiMarker } from '../../shared/ultramodern-build.ts';
import { StockItemSavepoints } from '../../src/services/stock-item-savepoints.service.ts';
import {
  observation,
  position,
  positionSetDriverRows,
  request,
  scope,
} from '../support/current-relevant-stock-position-set.ts';

const broadRequest = { mode: 'POTENTIALLY_RELEVANT_POSITIONS', scope: request.scope } as const;
const unusedActionRuntime: ActionRuntimeService = {
  resolveActionCommit: () => Effect.die('Action runtime is outside the Position-set Read proof'),
  resolveActionExecution: () => Effect.die('Action execution recovery is outside this fixture'),
  runAction: () => Effect.die('Action runtime is outside the Position-set Read proof'),
};

// The registered Read runtime takes evidence identifiers from Crypto; each live test builds Node Crypto in its scope.
const nodeCrypto = Layer.build(NodeCrypto.layer).pipe(
  Effect.map((context) => Context.get(context, SecureRandom.SecureRandom)),
);

const makeRegisteredPositionSetRuntime = Effect.fn('PositionSetTest.makeRegisteredRuntime')(
  function* makeRegisteredPositionSetRuntime(options: {
    readonly access: 'allowed' | 'denied';
    readonly ownerUnavailable?: boolean;
    readonly positions: typeof observation.positions;
  }) {
    const composition = yield* makeApplicationCompositionSnapshotFixture(
      ['inventory'],
      ultramodernApiMarker.buildMarker,
    );
    const compositionDocument = yield* Schema.encodeEffect(
      Schema.fromJsonString(ActiveApplicationCompositionSnapshotSchema),
    )(composition);
    const issuer = 'https://shell.inventory-runtime.test';
    const { privateKey, publicKey } = yield* Effect.promise(() => generateKeyPair('Ed25519'));
    const publicJwk = {
      ...(yield* Effect.promise(() => exportJWK(publicKey))),
      alg: 'EdDSA',
      kid: 'inventory-position-set-runtime',
      use: 'sig',
    };
    const jti = yield* SecureRandom.SecureRandom.use((crypto) => crypto.uuidV4());
    const issuedAt = Math.floor((yield* DateTime.nowAsDate).getTime() / 1000);
    const token = yield* Effect.promise(() =>
      new SignJWT({
        compositionRevision: composition.composition.revision,
        principal: {
          authBindingId: scope.authBindingId,
          authContextRef: scope.authContextRef,
          authMethod: scope.authMethod,
          legalEntityId: scope.legalEntityId,
          principalId: scope.principalId,
          tenantId: scope.tenantId,
          trustedStorefrontId: scope.trustedStorefrontId,
        },
        targetBuildMarker: ultramodernApiMarker.buildMarker,
        ver: 1,
      })
        .setProtectedHeader({ alg: 'EdDSA', kid: publicJwk.kid, typ: 'JWT' })
        .setIssuer(issuer)
        .setAudience('inventory')
        .setSubject(scope.principalId)
        .setIssuedAt(issuedAt)
        .setExpirationTime(issuedAt + GATEWAY_ASSERTION_TTL_SECONDS)
        .setJti(jti)
        .sign(privateKey),
    );
    const accessServices = yield* Layer.build(makeTestAccessGateLayers({ spec: testAccessSpecOf(options.access) }));
    const accessDecision = yield* bindLiveAccessGate.pipe(Effect.provideContext(accessServices));
    const harness = yield* makeReadTestHarness({
      // The original Read and the unused approval provider share this exact gate and its ports.
      accessDecision,
      compositionRevision: composition.composition.revision,
      executeOwnerQuery: (query) => {
        expect(query.scope).toEqual({ legalEntityId: scope.legalEntityId, tenantId: scope.tenantId });
        expect(query.params).toContain(request.scope.customerConfigurationId);
        expect(query.params).toContain(request.scope.stockItemRef.resourceId);
        expect(query.params).toContain(scope.tenantId);
        expect(query.params).not.toContain(position.stockPositionId);
        return options.ownerUnavailable === true
          ? Effect.fail(new SqlError({ reason: new ConnectionError({ cause: 'private scripted owner outage' }) }))
          : Effect.succeed(positionSetDriverRows(options.positions));
      },
      operationTime: observation.observedAt,
      ownerAuthorizationDecision: 'allowed',
      ownerRegistration: inventoryRegistration,
      scope,
    });
    const ownerApprovals = yield* Layer.build(
      makeOwnerActionApprovalsLive(ultramodernApiMarker, inventoryRegistration).pipe(
        Layer.provide(
          Layer.mergeAll(
            harness.ownerServices,
            Layer.succeedContext(accessServices),
            Layer.succeed(SecureRandom.SecureRandom, yield* SecureRandom.SecureRandom),
            Layer.succeed(
              ActiveApplicationCompositionService,
              makeActiveApplicationCompositionService(Effect.succeed(composition)),
            ),
          ),
        ),
      ),
    );
    let redemptions = 0;
    const serverConfiguration = Layer.mergeAll(
      Layer.succeedContext(ownerApprovals),
      Layer.succeed(ActionRuntime, unusedActionRuntime),
      Layer.succeed(StockItemSavepoints, {
        attemptEach: () => Effect.die('Bulk provisioning is outside the Position-set Read proof'),
      }),
      Layer.succeed(ActiveApplicationCompositionSource, { load: Effect.succeed(compositionDocument) }),
      ConfigProvider.layer(
        ConfigProvider.fromUnknown({
          ONTOS_GATEWAY_ISSUER: issuer,
          ONTOS_GATEWAY_PUBLIC_JWKS: yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))({
            keys: [publicJwk],
          }),
        }),
      ),
    );
    const assembled = makeInventoryApiRuntime(
      harness.layer,
      serverConfiguration,
      Layer.succeed(GatewayAssertionRedemptionService, {
        consume: (assertion) =>
          Effect.sync(() => {
            expect(assertion.audience).toBe('inventory');
            redemptions += 1;
          }),
      }),
    );
    const runtime = yield* Effect.acquireRelease(
      Effect.sync(() => assembled.createHandler()),
      (resource) => Effect.promise(() => resource.dispose()).pipe(Effect.orDie),
    );
    const statuses: number[] = [];
    const routerFetch: typeof fetch = (url, init) =>
      runtime.handler(new Request(url, init)).then((response) => {
        statuses.push(response.status);
        return response;
      });
    return {
      read: (...questions: readonly (typeof broadRequest | typeof request)[]) =>
        executeCurrentRelevantStockPositionSetWithAuthorization(
          { questions },
          `Bearer ${token}`,
          'registered-position-set',
          {
            baseUrl: 'https://inventory.example',
            compositionRevision: composition.composition.revision,
          },
        ).pipe(Effect.provideService(FetchHttpClient.Fetch, routerFetch)),
      snapshot: () => ({ ...harness.snapshot(), redemptions, statuses: [...statuses] }),
    };
  },
);

const problems = makeGovernedReadProblems({
  authentication: CurrentRelevantStockPositionSetAuthenticationProblemSchema,
  forbidden: CurrentRelevantStockPositionSetForbiddenProblemSchema,
  internal: CurrentRelevantStockPositionSetInternalProblemSchema,
  invalid: CurrentRelevantStockPositionSetInvalidProblemSchema,
  notFound: CurrentRelevantStockPositionSetNotFoundProblemSchema,
  policyConflict: CurrentRelevantStockPositionSetPolicyConflictProblemSchema,
  policyIneligible: CurrentRelevantStockPositionSetPolicyProblemSchema,
  unavailable: CurrentRelevantStockPositionSetUnavailableProblemSchema,
});

const transactionEvents = Effect.fn('StockPosition.transactionEvents')(function* events(statements: readonly string[]) {
  const parsed = yield* Effect.promise(() => parse(statements.join(';\n')));
  return (
    parsed.stmts?.flatMap(({ stmt }) => {
      if (!stmt) {
        return [];
      }
      if ('TransactionStmt' in stmt) {
        return [stmt.TransactionStmt.kind];
      }
      if ('InsertStmt' in stmt) {
        return [stmt.InsertStmt.relation?.relname];
      }
      if (!('SelectStmt' in stmt)) {
        return [];
      }
      const source = stmt.SelectStmt.fromClause?.[0];
      if (source && 'RangeVar' in source) {
        return [source.RangeVar.relname];
      }
      return (
        stmt.SelectStmt.targetList?.flatMap((target) => {
          const value = 'ResTarget' in target ? target.ResTarget.val : undefined;
          const name = value && 'FuncCall' in value ? value.FuncCall.funcname?.at(-1) : undefined;
          return name && 'String' in name ? [name.String.sval] : [];
        }) ?? []
      );
    }) ?? []
  );
});

describe('Current relevant StockPosition set HTTP request contract', () => {
  it.live('registered runtime and published client return the real broader owner-complete candidate set', () =>
    Effect.gen(function* registeredBroaderSet() {
      const runtime = yield* makeRegisteredPositionSetRuntime({ access: 'allowed', positions: [position] });
      const { answers } = yield* runtime.read(broadRequest);
      const [result] = answers;
      expect(answers).toHaveLength(1);
      expect(result?.outcome).toBe('COMPLETE');
      if (result?.outcome === 'COMPLETE') {
        expect(result.positionRefs.map((ref) => ref.resourceId)).toEqual([position.stockPositionId]);
        expect(result.completeness.scope.kind).toBe('SAFELY_BROADER_SCOPE');
        expect(result.sharingEligibility).toBe('NOT_EVALUATED');
        expect(result.verificationRule).toBe('OWNER_REVALIDATION_REQUIRED_AT_EACH_USE');
      }
      expect(runtime.snapshot().statuses).toEqual([200]);
      expect(runtime.snapshot().redemptions).toBe(1);
      expect(runtime.snapshot().ownerQueries).toHaveLength(1);
      expect(runtime.snapshot().evidenceWrites).toBe(1);
      expect(runtime.snapshot().stages).toContain('evidence_persisted');
      // Evidence commits in its own scoped transaction after the owner observation commits.
      const events = yield* transactionEvents(runtime.snapshot().statements);
      expect(events.filter((event) => event === 'TRANS_STMT_COMMIT')).toHaveLength(2);
      expect(events).not.toContain('TRANS_STMT_ROLLBACK');
      const owner = events.indexOf('stock_items');
      expect(owner).toBeGreaterThan(-1);
      const committed = events.indexOf('TRANS_STMT_COMMIT', owner + 1);
      expect(committed).toBeGreaterThan(owner);
      const begin = events.indexOf('TRANS_STMT_BEGIN', committed + 1);
      expect(begin).toBeGreaterThan(committed);
      expect(events.slice(begin, -2)).toContain('set_config');
      expect(events.slice(-2)).toEqual(['data_access_events', 'TRANS_STMT_COMMIT']);
    }).pipe(Effect.provideServiceEffect(SecureRandom.SecureRandom, nodeCrypto)),
  );

  it.live('registered runtime observes each question of a set on its own, in one Read', () =>
    Effect.gen(function* registeredSeveralSets() {
      const runtime = yield* makeRegisteredPositionSetRuntime({ access: 'allowed', positions: [position] });
      const { answers } = yield* runtime.read(broadRequest, request, broadRequest);
      expect(answers.map(({ outcome }) => outcome)).toEqual(['COMPLETE', 'UNPROVEN', 'COMPLETE']);
      expect(runtime.snapshot().redemptions).toBe(1);
      expect(runtime.snapshot().ownerQueries).toHaveLength(2);
      expect(runtime.snapshot().evidenceWrites).toBe(1);
    }).pipe(Effect.provideServiceEffect(SecureRandom.SecureRandom, nodeCrypto)),
  );

  it.live('registered runtime preserves proven empty broader membership', () =>
    Effect.gen(function* registeredOwnerEmpty() {
      const runtime = yield* makeRegisteredPositionSetRuntime({ access: 'allowed', positions: [] });
      const { answers } = yield* runtime.read(broadRequest);
      const [result] = answers;
      expect(answers).toHaveLength(1);
      expect(result?.outcome).toBe('COMPLETE');
      if (result?.outcome === 'COMPLETE') {
        expect(result.positionRefs).toEqual([]);
        expect(result.completeness.scope.kind).toBe('SAFELY_BROADER_SCOPE');
        expect(result.sharingEligibility).toBe('NOT_EVALUATED');
      }
      expect(runtime.snapshot().statuses).toEqual([200]);
      expect(runtime.snapshot().ownerQueries).toHaveLength(1);
      expect(runtime.snapshot().evidenceWrites).toBe(1);
    }).pipe(Effect.provideServiceEffect(SecureRandom.SecureRandom, nodeCrypto)),
  );

  it.live('registered runtime releases no complete set when the gate denies its capability', () =>
    Effect.gen(function* registeredMemberDenied() {
      const runtime = yield* makeRegisteredPositionSetRuntime({ access: 'denied', positions: [position] });
      const failure = yield* runtime.read(broadRequest).pipe(Effect.flip);
      expect(Schema.is(CurrentRelevantStockPositionSetForbiddenProblemSchema)(failure)).toBe(true);
      expect(runtime.snapshot().statuses).toEqual([403]);
      expect(runtime.snapshot().redemptions).toBe(1);
      expect(runtime.snapshot().ownerQueries).toEqual([]);
      // The canonical capability gate refuses the request before any owner observation.
      expect(runtime.snapshot().stages).not.toContain('handler_executed');
      expect(runtime.snapshot().stages).not.toContain('result_decoded');
      expect((yield* transactionEvents(runtime.snapshot().statements)).at(-1)).toBe('TRANS_STMT_COMMIT');
      expect(runtime.snapshot().evidenceWrites).toBe(1);
    }).pipe(Effect.provideServiceEffect(SecureRandom.SecureRandom, nodeCrypto)),
  );

  it.live('registered runtime maps unavailable owner observation to a sanitized typed 503 instead of empty', () =>
    Effect.gen(function* registeredOwnerUnavailable() {
      const runtime = yield* makeRegisteredPositionSetRuntime({
        access: 'allowed',
        ownerUnavailable: true,
        positions: [position],
      });
      const failure = yield* runtime.read(broadRequest).pipe(Effect.flip);
      expect(Schema.is(CurrentRelevantStockPositionSetUnavailableProblemSchema)(failure)).toBe(true);
      expect(JSON.stringify(failure)).not.toContain('private scripted owner outage');
      expect(runtime.snapshot().statuses).toEqual([503]);
      expect(runtime.snapshot().ownerQueries).toHaveLength(1);
      expect(runtime.snapshot().evidenceWrites).toBe(0);
      expect((yield* transactionEvents(runtime.snapshot().statements)).at(-1)).toBe('TRANS_STMT_ROLLBACK');
    }).pipe(Effect.provideServiceEffect(SecureRandom.SecureRandom, nodeCrypto)),
  );

  it.live('registered exact mode remains UNPROVEN without a composed Commerce verifier', () =>
    Effect.gen(function* registeredExactUnavailable() {
      const runtime = yield* makeRegisteredPositionSetRuntime({ access: 'allowed', positions: [position] });
      const result = yield* runtime.read(request);
      expect(result).toEqual({ answers: [{ outcome: 'UNPROVEN', reason: 'COMMERCE_CONTEXT_UNVERIFIABLE' }] });
      expect(runtime.snapshot().statuses).toEqual([200]);
      expect(runtime.snapshot().redemptions).toBe(1);
      expect(runtime.snapshot().ownerQueries).toEqual([]);
      expect(runtime.snapshot().evidenceWrites).toBe(1);
    }).pipe(Effect.provideServiceEffect(SecureRandom.SecureRandom, nodeCrypto)),
  );

  it.effect('real codec rejection is typed by the generated client before authentication or owner effects', () =>
    Effect.gen(function* malformedRequest() {
      let authenticationCalls = 0;
      let coreCalls = 0;
      const handler = makeGovernedReadHttpHandler({
        authenticatePrincipal: () => {
          authenticationCalls += 1;
          return Effect.succeed(scope);
        },
        problems,
        registration: currentRelevantStockPositionSetRead,
      });
      const handlers = HttpApiBuilder.group(
        CurrentRelevantStockPositionSetApi,
        'currentRelevantStockPositionSet',
        (routes) => routes.handle('execute', handler),
      );
      const unusedRuntimeService = {
        runRead: () => {
          coreCalls += 1;
          return Effect.fail(new ReadHandlerUnavailable({ code: 'read_handler_unavailable', reason: 'unused' }));
        },
      };
      const requestContext = Context.make(ReadRuntime, unusedRuntimeService);
      const server = yield* Effect.acquireRelease(
        Effect.sync(() =>
          HttpRouter.toWebHandler(
            HttpApiBuilder.layer(CurrentRelevantStockPositionSetApi).pipe(
              Layer.provide(handlers),
              Layer.provideMerge(RequestSchemaProblemLive),
              Layer.provide(Layer.succeed(ReadRuntime, unusedRuntimeService)),
              Layer.provide(HttpServer.layerServices),
            ),
            { disableLogger: true },
          ),
        ),
        (runtime) => Effect.promise(() => runtime.dispose()).pipe(Effect.orDie),
      );
      const badPayload = { questions: [{ ...request, mode: 'secret-invalid-mode' }] };
      const direct = yield* Effect.promise(() =>
        server.handler(
          new Request('https://inventory.example/reads/current-relevant-stock-position-set', {
            body: JSON.stringify(badPayload),
            headers: { 'content-type': 'application/json', 'x-correlation-id': 'invalid-http-test' },
            method: 'POST',
          }),
          requestContext,
        ),
      );
      expect(direct.status).toBe(400);
      expect(direct.headers.get('content-type')).toContain('application/problem+json');
      const problem = yield* Effect.promise(() => direct.json()).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(RequestSchemaProblemSchema)),
      );
      expect(problem.paths.some((path) => path.endsWith('mode'))).toBe(true);
      expect(JSON.stringify(problem)).not.toContain('secret-invalid-mode');
      const routerFetch: typeof fetch = (url, init) =>
        server.handler(new Request(url, { ...init, body: JSON.stringify(badPayload) }), requestContext);
      const clientResult = yield* executeCurrentRelevantStockPositionSetWithAuthorization(
        { questions: [request] },
        'Bearer controlled',
        'http-test',
        { baseUrl: 'https://inventory.example' },
      ).pipe(Effect.provideService(FetchHttpClient.Fetch, routerFetch), Effect.result);
      expect(Result.isFailure(clientResult)).toBe(true);
      if (Result.isFailure(clientResult)) {
        expect(Schema.is(RequestSchemaProblemSchema)(clientResult.failure)).toBe(true);
      }
      expect(authenticationCalls).toBe(0);
      expect(coreCalls).toBe(0);
    }),
  );
});
