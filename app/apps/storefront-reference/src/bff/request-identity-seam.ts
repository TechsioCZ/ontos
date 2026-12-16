import { AsyncLocalStorage } from 'node:async_hooks';

import { withD24Page } from '@app/storefront-foundation/d24';
import { Effect } from 'effect';
import { SecureRandom } from 'effect/crypto';

const hexOf = (bytes: Uint8Array): string => Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');

/** The correlation id of the request being rendered, as seen by everything the server runs for it after the guard. */
export const requestCorrelations = new AsyncLocalStorage<string>();

/** A new correlation id: random, the server's own, and nothing of the request. */
export const newCorrelation = SecureRandom.SecureRandom.pipe(
  Effect.flatMap((random) => random.randomBytes(12)),
  Effect.map(hexOf),
);

/**
 * Runs the reads of one request as one page of the Storefront API with one correlation id: the id every record the
 * server writes while it runs carries (`requestId`), and the id every call of the page states to the API
 * (`x-correlation-id`), so what a visitor was answered, the diagnostic written for it and the API's own log of the call
 * can be read together. The id is the server's own and random, never sent to the visitor (a failed render's 500 states
 * no id either, on purpose: the visitor is told nothing a request could be told apart by), and tells nothing of the
 * request, the visitor or the target. The guard makes it (`newCorrelation`) and stands it beside the request for the
 * server's later steps (`requestCorrelations`), so the record of a failed render carries the id of the reads of its page.
 * This module is the one place a request's identity is put on the log.
 */
export const withRequestIdentity =
  (calls: number, known?: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R | SecureRandom.SecureRandom> =>
    (known === undefined ? newCorrelation : Effect.succeed(known)).pipe(
      Effect.flatMap((correlation) =>
        withD24Page(calls, correlation)(effect).pipe(Effect.annotateLogs('requestId', correlation)),
      ),
    );

/** An effect whose records carry the id of the request they are written for. */
export const withCorrelationOf =
  (correlation: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.annotateLogs(effect, 'requestId', correlation);

/**
 * An effect that runs under the correlation id the guard stood beside the request (`requestCorrelations`), if it did: its
 * records carry that `requestId`. A step the guard did not start has no id, and its records have none.
 */
export const withStoredCorrelation = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.suspend(() => {
    const correlation = requestCorrelations.getStore();
    return correlation === undefined ? effect : withCorrelationOf(correlation)(effect);
  });
