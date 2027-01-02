// @rstest-environment happy-dom
import { Effect, Fiber, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { TestClock } from 'effect/testing';
import { FetchHttpClient } from 'effect/http';

import {
  DocumentCompositionRevisionError,
  pinDocumentCompositionRevision,
} from '../../src/document-composition-revision.ts';
import { isDocumentAppDenied, pinDocumentDeniedApps } from '../../src/document-denied-apps.ts';
import { GatewayForbiddenProblemSchema } from '../../src/gateway-context.ts';
import { makeOperationGateway } from '../../src/operation-gateway.ts';

const compositionRevision = 'a'.repeat(64);
const approvedTarget = {
  apiBaseUrl: '/shell-super-app-api/module-api/inventory-stock/build-1/inventory-stock-api',
  compositionRevision,
};

const gatewayAcquisitionFailure = {
  _tag: 'GatewayAcquisitionTestError',
  reason: 'issuer unavailable',
} as const;
const operationAttemptFailure = {
  _tag: 'OperationAttemptTestError',
  reason: 'operation unavailable',
} as const;

const audience = 'inventory-stock' as const;
const options = {
  baseUrl: new URL('https://shell.example.test'),
  cookie: 'session=test-session',
} as const;

it.effect('acquires one audience-scoped assertion and forwards options unchanged', () =>
  Effect.gen(function* audienceAssertionEffect() {
    yield* pinDocumentCompositionRevision(compositionRevision);
    const issuerCalls: {
      readonly audience: typeof audience;
      readonly compositionRevision: string;
      readonly options: typeof options;
    }[] = [];
    const authorizations: string[] = [];
    const gateway = makeOperationGateway(audience, (payload, receivedOptions) =>
      Effect.sync(() => {
        expect(receivedOptions).toBe(options);
        issuerCalls.push({ audience: payload.audience, compositionRevision: payload.compositionRevision, options });
        return {
          ...approvedTarget,
          expiresAt: 1_700_000_300,
          token: 'header.payload.signature',
        };
      }),
    );

    const result = yield* gateway.invoke((authorization, target) => {
      authorizations.push(authorization);
      expect(target).toEqual(approvedTarget);
      return Effect.succeed('completed' as const);
    }, options);

    expect(result).toBe('completed');
    expect(issuerCalls).toEqual([{ audience, compositionRevision, options }]);
    expect(authorizations).toEqual(['Bearer header.payload.signature']);
  }),
);

it.effect('keeps issuance and the owner attempt in the same invocation span', () =>
  Effect.gen(function* traceInvocation() {
    yield* pinDocumentCompositionRevision(compositionRevision);
    const issuedIn: string[] = [];
    const gateway = makeOperationGateway(audience, () =>
      Effect.currentSpan.pipe(
        Effect.map((span) => {
          issuedIn.push(span.spanId);
          return { ...approvedTarget, expiresAt: 1_700_000_300, token: 'test-token' };
        }),
        Effect.orDie,
      ),
    );
    const call = gateway.invoke(() => Effect.currentSpan);
    const first = yield* call;
    const second = yield* call;
    expect(issuedIn).toEqual([first.spanId, second.spanId]);
    expect(first.spanId).not.toBe(second.spanId);
    expect(first.name).toBe('OperationGateway.invoke');
  }),
);

it.effect('acquires a fresh assertion whenever an invocation Effect is executed', () =>
  Effect.gen(function* freshAssertionEffect() {
    yield* pinDocumentCompositionRevision(compositionRevision);
    let acquisitions = 0;
    const gateway = makeOperationGateway(audience, () =>
      Effect.sync(() => {
        acquisitions += 1;
        return { ...approvedTarget, expiresAt: 1_700_000_300, token: `attempt-${acquisitions}` };
      }),
    );
    const authorizations: string[] = [];
    const invocation = gateway.invoke((authorization) =>
      Effect.sync(() => {
        authorizations.push(authorization);
      }),
    );

    yield* invocation;
    yield* invocation;

    expect(acquisitions).toBe(2);
    expect(authorizations).toEqual(['Bearer attempt-1', 'Bearer attempt-2']);
  }),
);

it.effect('preserves issuer failure and does not construct the attempted Effect', () =>
  Effect.gen(function* issuerFailureEffect() {
    yield* pinDocumentCompositionRevision(compositionRevision);
    let attemptCalls = 0;
    const gateway = makeOperationGateway(audience, () => Effect.fail(gatewayAcquisitionFailure));

    const received = yield* gateway
      .invoke(() => {
        attemptCalls += 1;
        return Effect.succeed('must not run');
      })
      .pipe(Effect.flip);

    expect(received).toBe(gatewayAcquisitionFailure);
    expect(attemptCalls).toBe(0);
  }),
);

it.effect('preserves the attempted-operation failure without translation', () =>
  Effect.gen(function* attemptFailureEffect() {
    yield* pinDocumentCompositionRevision(compositionRevision);
    const gateway = makeOperationGateway(audience, () =>
      Effect.succeed({ ...approvedTarget, expiresAt: 1_700_000_300, token: 'test-token' }),
    );

    const received = yield* gateway.invoke(() => Effect.fail(operationAttemptFailure)).pipe(Effect.flip);

    expect(received).toBe(operationAttemptFailure);
  }),
);

it.effect('keeps the original document revision after renewal and refuses replacement', () =>
  Effect.gen(function* renewedDocumentRevisionEffect() {
    yield* pinDocumentCompositionRevision(compositionRevision);
    const replacement = yield* pinDocumentCompositionRevision('b'.repeat(64)).pipe(Effect.flip);
    expect(replacement.reason).toBe('revision-mismatch');
    const gateway = makeOperationGateway(audience, (payload) => {
      expect(payload.compositionRevision).toBe(compositionRevision);
      return Effect.succeed({ ...approvedTarget, expiresAt: 1_700_000_300, token: 'original-release-token' });
    });
    yield* gateway.invoke(() => Effect.void);
  }),
);

// Since 15b9d091e0 a browser tab retries a release mismatch for about a minute while a deploy switches releases
// (re-reading the page's release each round); the test clock runs those backoff rounds instantly.
it.effect('rejects issuer admission for a different document before constructing the owner invocation', () =>
  Effect.gen(function* rejectedIssuerReleaseEffect() {
    yield* pinDocumentCompositionRevision(compositionRevision);
    for (const status of [200, 503]) {
      let attempts = 0;
      let issued = 0;
      const signals: AbortSignal[] = [];
      const gateway = makeOperationGateway(audience, () =>
        Effect.sync(() => {
          issued += 1;
          return {
            ...approvedTarget,
            compositionRevision: 'b'.repeat(64),
            expiresAt: 1_700_000_300,
            token: 'other-release',
          };
        }),
      );
      const fiber = yield* gateway
        .invoke(() => {
          attempts += 1;
          return Effect.void;
        })
        .pipe(
          Effect.flip,
          Effect.provideService(FetchHttpClient.Fetch, (_url, init) => {
            const signal = init?.signal;
            expect(signal?.aborted).toBe(false);
            if (signal !== undefined && signal !== null) {
              signals.push(signal);
            }
            const html =
              status === 200 ? `<meta name="ontos-composition-revision" content="${compositionRevision}">` : null;
            return Promise.resolve(new Response(html, { status }));
          }),
          Effect.forkChild,
        );
      yield* TestClock.adjust('5 minutes');
      const failure = yield* Fiber.join(fiber);
      expect(failure).toBeInstanceOf(DocumentCompositionRevisionError);
      expect(failure).toMatchObject({ reason: 'revision-mismatch' });
      expect(issued).toBe(7);
      expect(attempts).toBe(0);
      expect(signals).toHaveLength(6);
      expect(signals.every((signal) => signal.aborted)).toBe(true);
    }
  }),
);

it.effect('asks an uncertain commit again until its outcome is known, unless the caller reads it itself', () =>
  Effect.gen(function* uncertainCommitEffect() {
    yield* pinDocumentCompositionRevision(compositionRevision);
    const gateway = makeOperationGateway(audience, () =>
      Effect.succeed({ ...approvedTarget, expiresAt: 1_700_000_300, token: 'test-token' }),
    );
    const uncertain = { resolution: 'RESOLVE_COMMIT', retryCommand: false, status: 503 } as const;
    let attempts = 0;
    const attempt = () =>
      Effect.suspend(() => {
        attempts += 1;
        return attempts === 1 ? Effect.fail(uncertain) : Effect.succeed('saved reply' as const);
      });
    const resolving = yield* gateway.invoke(attempt).pipe(Effect.forkChild);
    yield* TestClock.adjust('1 second');
    expect(yield* Fiber.join(resolving)).toBe('saved reply');
    expect(attempts).toBe(2);

    attempts = 0;
    const failure = yield* gateway.invoke(attempt, { uncertainCommit: 'caller' }).pipe(Effect.flip);
    expect(failure).toEqual(uncertain);
    expect(attempts).toBe(1);
  }),
);

it.effect(
  'reports a conflict met while resolving an uncertain commit as uncertain, an already committed Action as is',
  () =>
    Effect.gen(function* conflictWhileResolvingEffect() {
      yield* pinDocumentCompositionRevision(compositionRevision);
      const gateway = makeOperationGateway(audience, () =>
        Effect.succeed({ ...approvedTarget, expiresAt: 1_700_000_300, token: 'test-token' }),
      );
      const uncertain = { resolution: 'RESOLVE_COMMIT', retryCommand: false, status: 503 } as const;
      const conflict = { code: 'revision_conflict', status: 409 } as const;
      const committed = { resolution: 'REFRESH_GOVERNED_READS', retryCommand: false, status: 409 } as const;
      const failureAfterUncertainty = Effect.fn(function* failureAfterUncertainty(
        later: typeof committed | typeof conflict,
      ) {
        let attempts = 0;
        const pending = yield* gateway
          .invoke(() =>
            Effect.suspend(() => {
              attempts += 1;
              return Effect.fail(attempts === 1 ? uncertain : later);
            }),
          )
          .pipe(Effect.flip, Effect.forkChild);
        yield* TestClock.adjust('1 second');
        const failure = yield* Fiber.join(pending);
        expect(attempts).toBe(2);
        return failure;
      });
      expect(yield* failureAfterUncertainty(conflict)).toEqual(uncertain);
      expect(yield* failureAfterUncertainty(committed)).toEqual(committed);
      expect(yield* gateway.invoke(() => Effect.fail(conflict)).pipe(Effect.flip)).toEqual(conflict);
    }),
);

it.effect(
  'rejects an off-origin target from a custom issuer before exposing its credential to an owner invocation',
  () =>
    Effect.gen(function* invalidIssuerTargetEffect() {
      yield* pinDocumentCompositionRevision(compositionRevision);
      let attempts = 0;
      const gateway = makeOperationGateway(audience, () =>
        Effect.succeed({
          ...approvedTarget,
          apiBaseUrl: 'https://attacker.example/owner-api',
          expiresAt: 1_700_000_300,
          token: 'must-stay-in-shell',
        }),
      );
      const failure = yield* gateway
        .invoke(() => {
          attempts += 1;
          return Effect.void;
        })
        .pipe(Effect.flip);
      expect(Schema.isSchemaError(failure)).toBe(true);
      expect(attempts).toBe(0);
    }),
);

it.effect('answers a shell-denied audience as GatewayForbiddenProblem without issuing or calling the owner', () =>
  Effect.gen(function* deniedAudienceEffect() {
    yield* pinDocumentCompositionRevision(compositionRevision);
    expect(isDocumentAppDenied(audience)).toBe(false);
    pinDocumentDeniedApps([audience], globalThis.document);
    expect(isDocumentAppDenied(audience)).toBe(true);
    expect(isDocumentAppDenied('party-registry')).toBe(false);
    let attempted = false;
    const failure = yield* makeOperationGateway(audience)
      .invoke(() => Effect.sync(() => (attempted = true)))
      .pipe(Effect.flip);
    expect(Schema.is(GatewayForbiddenProblemSchema)(failure)).toBe(true);
    expect(attempted).toBe(false);
  }),
);
