import { PageRefusedError, releaseGate } from '@app/storefront-foundation/bff';
import type { MandatoryReadFailure } from '@app/storefront-foundation/bff';
import {
  OwnerRateLimitedError,
  OwnerResponseMismatchError,
  OwnerUnavailableError,
} from '@app/storefront-foundation/resolution';
import { StorefrontApplicationIdentitySchema } from '@app/storefront-url-contracts';
import type { LogLevel } from 'effect';
import { Layer, Duration, Effect, Fiber, Logger, References, Schema } from 'effect';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';

import { decodeProfile } from '../support/deployment.ts';
import { getRequest, okOutcome, recordingResolution } from '../support/gate.ts';
import { application } from '../support/page.ts';

const profile = decodeProfile();
const request = getRequest({ rawQuery: 'token=visitor-secret' });
const text = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

interface Logged {
  readonly level: LogLevel.LogLevel;
  readonly record: unknown;
}

/** The answer of a page read that ends as stated, and every record the server writes about it at the level it runs at. */
const answering = (reads: Effect.Effect<string, MandatoryReadFailure>, outcome = okOutcome(application)) => {
  const logged: Logged[] = [];
  const logger = Logger.make(({ logLevel, message }) => {
    logged.push({ level: logLevel, record: message });
  });
  const run = Effect.flatMap(Layer.build(recordingResolution(outcome).layer), (resolution) =>
    Effect.provideContext(releaseGate({ profile, reads: () => reads, request }), resolution),
  ).pipe(
    Effect.provideService(Logger.CurrentLoggers, new Set([logger])),
    Effect.provideService(References.MinimumLogLevel, 'Info'),
  );
  return { logged, run };
};

const failures = [
  {
    failure: new OwnerResponseMismatchError({
      correlationId: 'owner-42',
      ownerCode: 'PRODUCT_OTHER',
      reason: 'The Product answer is not for the Product and channel asked',
    }),
    level: 'Warn',
    record: { failure: 'OwnerResponseMismatchError', ownerCode: 'PRODUCT_OTHER', ownerCorrelation: 'owner-42' },
    status: 503,
  },
  {
    failure: new OwnerUnavailableError({ reason: 'The Storefront API could not be reached' }),
    level: 'Warn',
    record: { failure: 'OwnerUnavailableError' },
    status: 503,
  },
  {
    failure: new OwnerRateLimitedError({ reason: 'limited', retryAfterSeconds: 4 }),
    level: 'Warn',
    record: { failure: 'OwnerRateLimitedError' },
    status: 429,
  },
  {
    failure: new PageRefusedError({ refusal: { outcome: 'NOT_DISCLOSED' } }),
    level: 'Info',
    record: { failure: 'PageRefusedError', refusal: 'NOT_DISCLOSED' },
    status: 404,
  },
] as const;

// review M3 (D-4): a page that is not answered says why in the server's log, and the visitor learns nothing of it
it.effect('records every failed page read with its reason class, the owner’s code and correlation id', () =>
  Effect.gen(function* recorded() {
    for (const { failure, level, record, status } of failures) {
      const { logged, run } = answering(Effect.fail(failure));
      const decision = yield* run;
      expect(decision.kind === 'ANSWER' ? decision.response.status : undefined).toBe(status);
      expect(logged.map((entry) => entry.level)).toEqual([level]);
      expect(logged[0]?.record).toContainEqual(expect.objectContaining({ ...record, status }));
      expect(text(logged[0]?.record)).not.toContain('visitor-secret');
    }
  }),
);

it.effect('records a page whose reads ran past their deadline', () =>
  Effect.gen(function* late() {
    const { logged, run } = answering(Effect.never);
    const fiber = yield* Effect.forkChild(run);
    yield* TestClock.adjust(Duration.seconds(8));
    const decision = yield* Fiber.join(fiber);
    expect(decision.kind === 'ANSWER' ? decision.response.status : undefined).toBe(503);
    expect(logged.map((entry) => entry.level)).toEqual(['Warn']);
    expect(logged[0]?.record).toContainEqual(expect.objectContaining({ failure: 'DEADLINE' }));
  }),
);

it.effect('records a page that no context of this application can be built for, and a host it does not approve', () =>
  Effect.gen(function* refused() {
    const other = answering(
      Effect.succeed('VIEW'),
      okOutcome(
        yield* Schema.decodeUnknownEffect(StorefrontApplicationIdentitySchema)({
          ...application,
          storefrontAppId: 'another-shop',
        }),
      ),
    );
    const decision = yield* other.run;
    expect(decision.kind === 'ANSWER' ? decision.response.status : undefined).toBe(404);
    expect(other.logged[0]?.record).toContainEqual(expect.objectContaining({ failure: 'RequestContextRefusedError' }));
    expect(other.logged[0]?.record).toContainEqual(expect.objectContaining({ refusal: 'APPLICATION_MISMATCH' }));

    const logged: unknown[] = [];
    const logger = Logger.make(({ message }) => {
      logged.push(message);
    });
    yield* releaseGate({
      profile,
      reads: () => Effect.succeed('VIEW'),
      request: getRequest({ headers: { host: 'evil.example' } }),
    }).pipe(
      Effect.provideContext(yield* Layer.build(recordingResolution(okOutcome()).layer)),
      Effect.provideService(Logger.CurrentLoggers, new Set([logger])),
    );
    expect(logged[0]).toContainEqual(expect.objectContaining({ failure: 'HOST_NOT_APPROVED' }));
  }),
);
