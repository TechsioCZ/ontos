import { randomUUID } from 'node:crypto';
import { SecureRandom } from 'effect/crypto';
import type { Schema } from 'effect';
import { Deferred, Effect, Layer, Result } from 'effect';
import { TestClock } from 'effect/testing';
import { FetchHttpClient } from 'effect/http';
import { describe, expect, it } from 'effect-rstest';
import {
  isDiscoveryPreviewProof,
  runDiscoveryPreview,
} from '../integration/support/commerce-search-discovery-preview.mts';

import { previewFixture, previewResults } from './support/commerce-search-discovery-preview.spec.mts';

const staffBearer = 'Bearer staff';
const correlationHeader = 'x-correlation-id';
const input = {
  compositionRevision: 'b'.repeat(64),
  hiddenProductId: randomUUID(),
  ownerBaseUrl: () => 'https://fixture.invalid/commerce-search-api',
  productId: randomUUID(),
  rankingProductIds: Array.from({ length: 6 }, () => randomUUID())
    .toSorted()
    .toReversed(),
  revisionId: randomUUID(),
  storefrontAppId: 'czech-mugs',
  tenantId: randomUUID(),
};
const { comparison, explained, side, unseen, visible } = previewResults(input);
const exercise = (
  answer: Schema.JsonObject = comparison,
  mode = 'normal',
  visibility = visible,
  pause?: Deferred.Deferred<() => void>,
  explanations?: NonNullable<Parameters<typeof previewFixture>[1]>['explanations'],
) => {
  const { calls, preview, respond } = previewFixture(input, { answer, explanations, mode, visibility });
  const run = Effect.gen(function* previewRequest() {
    const services = yield* Layer.build(SecureRandom.layerWebCrypto);
    return yield* runDiscoveryPreview({ ...input, ...preview }).pipe(
      Effect.provideContext(services),
      Effect.provideService(FetchHttpClient.Fetch, async (url, init) => {
        const request = new Request(url, init);
        const reply = respond(request, await request.text());
        if (pause !== undefined && calls.length === 5) {
          const adjusted = Promise.withResolvers<null>();
          Deferred.doneUnsafe(
            pause,
            Effect.succeed(() => adjusted.resolve(null)),
          );
          await adjusted.promise;
        }
        return reply;
      }),
    );
  });
  return { calls, run };
};
describe('private discovery draft preview', () => {
  it.effect('isolates both credentials and replays only the proof against a fresh delegation', () =>
    Effect.gen(function* successful() {
      const { calls, run } = exercise();
      const proof = yield* run;
      expect(isDiscoveryPreviewProof(proof, input)).toBe(true);
      expect(isDiscoveryPreviewProof({}, input)).toBe(false);
      expect(isDiscoveryPreviewProof(proof, { ...input, revisionId: randomUUID() })).toBe(false);
      expect(
        isDiscoveryPreviewProof(proof, { ...input, rankingProductIds: [...input.rankingProductIds].toReversed() }),
      ).toBe(false);
      expect(isDiscoveryPreviewProof(proof, { ...input, productId: randomUUID() })).toBe(false);
      const [staff, one, guest, two, replay, again, , positive, mug, , mugGuest] = calls;
      if (!again || !positive || !mug || !mugGuest) {
        return yield* Effect.fail(new Error('Missing controls'));
      }
      if (!staff || !one || !guest || !two || !replay) {
        return yield* Effect.fail(new Error('Missing governed call'));
      }
      expect(calls.map((c) => c.headers.get('authorization'))).toEqual([
        staffBearer,
        null,
        'Bearer guest-2',
        null,
        'Bearer guest-4',
        staffBearer,
        null,
        'Bearer guest-7',
        staffBearer,
        null,
        'Bearer guest-10',
        staffBearer,
        null,
        'Bearer guest-13',
        staffBearer,
        null,
        'Bearer guest-16',
        staffBearer,
        null,
        'Bearer guest-19',
      ]);
      expect(calls.map((c) => c.headers.get('x-api-key'))).toEqual([
        null,
        'module',
        null,
        'module',
        null,
        null,
        'module',
        null,
        null,
        'module',
        null,
        null,
        'module',
        null,
        null,
        'module',
        null,
        null,
        'module',
        null,
      ]);
      const correlation = staff.headers.get(correlationHeader);
      expect(correlation).toBeTruthy();
      expect(again.body['intent']).toEqual(staff.body['intent']);
      expect(mug.body['intent']).toMatchObject({ query: 'Horní hrnek' });
      expect(positive.body).toEqual({ proof: 'proof-6', request: again.body });
      expect(mugGuest.body).toEqual({ proof: 'proof-9', request: mug.body });
      const explains = [calls[11], calls[14], calls[17]].map((c) => c?.body['explain']);
      expect(explains.slice(0, 2)).toMatchObject([
        { resourceId: input.rankingProductIds[4], tenantId: input.tenantId },
        { resourceId: input.hiddenProductId, tenantId: input.tenantId },
      ]);
      expect(explains[2]).toMatchObject({ tenantId: input.tenantId });
      for (const known of [...input.rankingProductIds, input.productId, input.hiddenProductId]) {
        expect(explains[2]).not.toMatchObject({ resourceId: known });
      }
      expect(calls[13]?.body).toEqual({ proof: 'proof-12', request: calls[11]?.body });
      expect(new Set([staff, again, mug].map((c) => c.body['executionNonce'])).size).toBe(3);
      expect(new Set([staff, again, mug].map((c) => c.headers.get(correlationHeader))).size).toBe(3);
      expect(calls.slice(0, 5).every((c) => c.headers.get(correlationHeader) === correlation)).toBe(true);
      expect(staff.body['executionNonce']).not.toBe(correlation);
      expect(staff.body['revisionId']).toBe(input.revisionId);
      expect(guest.body).toEqual({ proof: 'proof', request: staff.body });
      expect(replay.body).toEqual(guest.body);
      expect(one.body['exchangeId']).not.toBe(two.body['exchangeId']);
      for (const c of [one, two]) {
        expect(c.body).toMatchObject({
          audience: 'commerce-search',
          legalEntityScope: 'subject',
          subject: { _tag: 'Assertion', sourceAssertion: 'source' },
        });
      }
      return yield* Effect.void;
    }),
  );
  it.effect('stops before delegation on staff refusal', () =>
    Effect.gen(function* denied() {
      const { calls, run } = exercise(comparison, 'denied');
      expect(Result.isFailure(yield* Effect.result(run))).toBe(true);
      expect(calls).toHaveLength(1);
    }),
  );
  it.effect('rejects empty, unchanged, reordered, hidden or miscounted results and unproven replay refusals', () =>
    Effect.gen(function* malformed() {
      for (const answer of [
        { kind: 'empty_query' },
        { ...comparison, proposed: comparison.live },
        { ...comparison, live: side(0, 1, 2, 3, 5) },
        { ...comparison, proposed: side(0, 2, 1, 3, 6, 5) },
        { ...comparison, live: { ...comparison.live, total: 6 } },
      ]) {
        const { calls, run } = exercise(answer);
        expect(Result.isFailure(yield* Effect.result(run))).toBe(true);
        expect(calls).toHaveLength(3);
      }
      yield* TestClock.adjust('1 second');
      for (const mode of ['reuse', 'accepted', 'wrongProblem', 'sameProof', 'stillDenied', 'expiredGuest']) {
        expect(Result.isFailure(yield* Effect.result(exercise(comparison, mode).run))).toBe(true);
      }
    }),
  );
  it.effect('rejects a refusal at the exact proof expiry boundary', () =>
    Effect.gen(function* expired() {
      const replay = yield* Deferred.make<() => void>();
      yield* Deferred.await(replay).pipe(
        Effect.flatMap((resume) => TestClock.adjust('30 seconds').pipe(Effect.andThen(Effect.sync(resume)))),
        Effect.forkScoped,
      );
      const { calls, run } = exercise(comparison, 'normal', visible, replay);
      expect(Result.isFailure(yield* Effect.result(run))).toBe(true);
      expect(calls).toHaveLength(5);
    }),
  );
  it.effect('requires exactly the visible mug on both sides and stops on reauthorization denial', () =>
    Effect.gen(function* disclosure() {
      for (const bad of [side(), side(6), side(7, 6), { ...side(7), total: 2 }]) {
        for (const key of ['live', 'proposed']) {
          const { calls, run } = exercise(comparison, 'normal', { ...visible, [key]: bad });
          expect(Result.isFailure(yield* Effect.result(run))).toBe(true);
          expect(calls).toHaveLength(11);
        }
      }
      const { calls, run } = exercise(comparison, 'secondDenied');
      expect(Result.isFailure(yield* Effect.result(run))).toBe(true);
      expect(calls).toHaveLength(6);
    }),
  );
  it.effect('requires the synonym Product explained only on the draft and unseen Products never explained', () =>
    Effect.gen(function* explain() {
      const shown = explained.proposed;
      for (const [bad, failsAt] of [
        [[{ ...explained, live: shown }, unseen, unseen], 14],
        [[{ ...explained, proposed: { ...shown, position: 6 } }, unseen, unseen], 14],
        [[{ ...explained, proposed: { ...shown, matches: shown.matches.slice(1) } }, unseen, unseen], 14],
        [[explained, { ...unseen, live: shown }, unseen], 17],
        [[explained, unseen, { ...unseen, proposed: shown }], 20],
      ] as const) {
        const { calls, run } = exercise(comparison, 'normal', visible, undefined, bad);
        expect(Result.isFailure(yield* Effect.result(run))).toBe(true);
        expect(calls).toHaveLength(failsAt);
      }
    }),
  );
  it.effect('sanitizes credential-bearing signer defects', () =>
    Effect.gen(function* sanitized() {
      const result = yield* Effect.result(
        runDiscoveryPreview({
          ...input,
          ...previewFixture(input).preview,
          signPreviewStaff: () => Effect.die(new Error('secret assertion')),
        }).pipe(Effect.provideContext(yield* Layer.build(SecureRandom.layerWebCrypto))),
      );
      expect(Result.isFailure(result)).toBe(true);
    }),
  );
});
