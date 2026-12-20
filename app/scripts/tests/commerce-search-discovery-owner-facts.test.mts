import { randomUUID } from 'node:crypto';

import {
  executeActivateStorefrontSearchConfigurationWithAuthorization,
  executeRequestSearchProjectionWorkWithAuthorization,
} from '@app/commerce-search/api/client';
import { Effect, Schema } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { describe, expect, it } from 'effect-rstest';

import { ActivateStorefrontSearchConfigurationPayloadSchema } from '../../verticals/commerce-search/shared/actions/activate-storefront-search-configuration.ts';
import { RequestSearchProjectionWorkResultSchema } from '../../verticals/commerce-search/shared/actions/request-search-projection-work.ts';
import {
  discoveryOwnerActionLayer,
  expectDiscoveryBlockedActivation,
  runDiscoveryOwnerAction,
} from '../integration/support/commerce-search-discovery-owner-facts.mts';

const problemType = 'about:blank';
const projectionAction = 'request-search-projection-work';
const projection = () =>
  executeRequestSearchProjectionWorkWithAuthorization(
    { kind: 'ENROLL', languageTag: 'cs-CZ', marketId: randomUUID(), storefrontAppId: 'native-shop-cz' },
    'Bearer fixture',
    randomUUID(),
    {
      baseUrl: 'https://fixture.invalid/commerce-search-api',
      compositionRevision: '0'.repeat(64),
      idempotencyKey: randomUUID(),
    },
  );
const observe = (effect = projection()) =>
  runDiscoveryOwnerAction(projectionAction, RequestSearchProjectionWorkResultSchema, effect);

const activation = () =>
  executeActivateStorefrontSearchConfigurationWithAuthorization(
    Schema.decodeUnknownSync(ActivateStorefrontSearchConfigurationPayloadSchema)({
      expectedGeneration: 0,
      operation: { kind: 'ACTIVATE', revisionId: randomUUID(), validationId: randomUUID() },
      storefrontAppId: 'native-shop-cz',
    }),
    'Bearer fixture',
    randomUUID(),
    {
      baseUrl: 'https://fixture.invalid/commerce-search-api',
      compositionRevision: '0'.repeat(64),
      idempotencyKey: randomUUID(),
    },
  );
const stale = {
  _tag: 'ActivateStorefrontSearchConfigurationActionConflictProblem',
  code: 'stale_validation',
  detail: 'private owner details',
  status: 409,
  title: 'Conflict',
  type: problemType,
};

describe('Discovery fixture governed Action receipts', () => {
  it.effect('requires a single failed activation with the exact stale validation wire conflict', () =>
    Effect.gen(function* blocked() {
      yield* expectDiscoveryBlockedActivation(activation());
      for (const invocation of [
        Effect.fail('no response'),
        activation().pipe(Effect.ignore),
        activation().pipe(Effect.ignore, Effect.andThen(activation())),
      ]) {
        const error = yield* expectDiscoveryBlockedActivation(invocation).pipe(Effect.flip);
        expect(error).toBeInstanceOf(Error);
      }
    }).pipe(
      Effect.provide(discoveryOwnerActionLayer),
      Effect.provideService(FetchHttpClient.Fetch, async () => Response.json(stale, { status: 409 })),
    ),
  );
  it.effect(
    'rejects redirects, other refusals, malformed problems and successful activation without leaking details',
    () =>
      Effect.gen(function* refused() {
        const redirected = Response.json(stale, { status: 409 });
        Object.defineProperty(redirected, 'redirected', { value: true });
        for (const reply of [
          redirected,
          Response.json(stale, { status: 422 }),
          Response.json({ activationId: randomUUID(), generation: 1, revisionId: randomUUID() }),
          new Response('private cause', { status: 409 }),
          ...[
            { code: 'action_request_hash_conflict' },
            { code: 'stale_generation' },
            { _tag: 'OtherConflictProblem' },
            { secret: 'private value' },
            { status: 422 },
          ].map((change) => Response.json({ ...stale, ...change }, { status: 409 })),
        ]) {
          const error = yield* expectDiscoveryBlockedActivation(activation()).pipe(
            Effect.provideService(FetchHttpClient.Fetch, async () => reply),
            Effect.flip,
          );
          expect(error).toBeInstanceOf(Error);
        }
      }).pipe(Effect.provide(discoveryOwnerActionLayer)),
  );

  it.effect('isolates concurrent invocations of the same Action and requires an actual reply', () =>
    Effect.gen(function* isolate() {
      const receipts = [{ requestId: randomUUID() }, { requestId: randomUUID() }];
      const actual = yield* Effect.forEach(
        receipts,
        (receipt) => observe().pipe(Effect.provideService(FetchHttpClient.Fetch, async () => Response.json(receipt))),
        { concurrency: 'unbounded' },
      );
      expect(actual).toEqual(receipts);
      const noWire = yield* runDiscoveryOwnerAction(
        projectionAction,
        RequestSearchProjectionWorkResultSchema,
        Effect.succeed(receipts[0]),
      ).pipe(Effect.flip);
      expect(noWire).toBeInstanceOf(Error);
    }).pipe(Effect.provide(discoveryOwnerActionLayer)),
  );
  it.effect('refuses duplicate receipts, successful HTTP with excess fields, and failed generated calls', () =>
    Effect.gen(function* reject() {
      const reply = { requestId: randomUUID() };
      const duplicate = yield* observe(projection().pipe(Effect.andThen(projection()))).pipe(Effect.flip);
      expect(duplicate).toBeInstanceOf(Error);
      const extra = yield* observe().pipe(
        Effect.provideService(FetchHttpClient.Fetch, async () => Response.json({ ...reply, secret: 'private value' })),
        Effect.flip,
      );
      expect(extra).toBeInstanceOf(Error);
      const failed = yield* runDiscoveryOwnerAction(
        projectionAction,
        RequestSearchProjectionWorkResultSchema,
        projection().pipe(Effect.andThen(Effect.fail(new Error('private cause')))),
      ).pipe(Effect.flip);
      expect(failed).toBeInstanceOf(Error);
    }).pipe(
      Effect.provide(discoveryOwnerActionLayer),
      Effect.provideService(FetchHttpClient.Fetch, async () => Response.json({ requestId: randomUUID() })),
    ),
  );
});
