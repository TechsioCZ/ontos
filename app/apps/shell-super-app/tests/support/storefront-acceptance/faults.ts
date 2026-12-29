import { Clock, Effect } from 'effect';

import type { ShellInterceptor, Unit } from '../commerce-storefront-world.ts';

/*
 * Fault injection for the acceptance, built on what the composed world already has: the Shell interceptor every relayed
 * owner call passes through, and the byte-for-byte TCP relay. Each fault is a value a scenario installs for the length of
 * one step and that is removed when the step ends; a scenario records the injection point and what it observed.
 */

/** A relayed owner call of the Shell's module transport: the same test as the world's, kept here so a unit test loads no owner. */
const isOwnerCall = (pathname: string, owner: Unit) =>
  pathname.includes('/module-api/') && pathname.includes(`/${owner}`);

/** The named owner answers after `millis`, then as it would have. */
export const delayedOwner =
  (owner: Unit, millis: number): ShellInterceptor =>
  (call, forward) =>
    isOwnerCall(call.pathname, owner) ? Effect.sleep(millis).pipe(Effect.andThen(forward)) : forward;

const noteAnswer = Effect.fnUntraced(function* note(answered: (atMillis: number) => void) {
  const at = yield* Clock.currentTimeMillis;
  answered(at);
});

/** As `delayedOwner`, telling when each delayed answer was given, in the clock's milliseconds. */
export const slowedOwner =
  (owner: Unit, millis: number, answered: (atMillis: number) => void): ShellInterceptor =>
  (call, forward) =>
    isOwnerCall(call.pathname, owner)
      ? Effect.sleep(millis).pipe(
          Effect.andThen(forward),
          Effect.tap(() => noteAnswer(answered)),
        )
      : forward;

/** The named owner answers `status` with `body` instead of its own answer: INDETERMINATE, CONFLICT, UNAVAILABLE. */
export const answeringOwner =
  (owner: Unit, status: number, body = ''): ShellInterceptor =>
  (call, forward) =>
    isOwnerCall(call.pathname, owner)
      ? Effect.succeed(
          new Response(body === '' ? null : body, { headers: { 'content-type': 'application/problem+json' }, status }),
        )
      : forward;

const rewriteAnswer = Effect.fnUntraced(function* rewritten(response: Response, rewrite: (body: string) => string) {
  const text = yield* Effect.promise(async () => await response.text());
  const headers = new Headers(response.headers);
  headers.delete('content-length');
  return new Response(rewrite(text), { headers, status: response.status });
});

/**
 * The named owner answers its read at `path` with what `rewrite` makes of its own answer: a shape its contract allows
 * and the world cannot otherwise produce.
 */
export const rewrittenOwner =
  (owner: Unit, path: string, rewrite: (body: string) => string): ShellInterceptor =>
  (call, forward) =>
    isOwnerCall(call.pathname, owner) && call.pathname.endsWith(path)
      ? forward.pipe(Effect.flatMap((response) => rewriteAnswer(response, rewrite)))
      : forward;

/** What a lossy channel does to a numbered sequence of invalidation signals. */
export interface SignalFaults {
  /** Indexes of signals that never arrive. */
  readonly drop?: readonly number[];
  /** Indexes of signals delivered twice in a row. */
  readonly duplicate?: readonly number[];
  /** Pairs of indexes whose delivery order is swapped. */
  readonly swap?: readonly (readonly [number, number])[];
}

/** The sequence a consumer receives for signals `0..n-1` under the faults. Pure, so a scenario can state it exactly. */
export const deliveredSignals = <Signal>(signals: readonly Signal[], faults: SignalFaults): readonly Signal[] => {
  const order = signals.map((_, index) => index);
  for (const [first, second] of faults.swap ?? []) {
    const a = order.indexOf(first);
    const b = order.indexOf(second);
    if (a !== -1 && b !== -1) {
      order[a] = second;
      order[b] = first;
    }
  }
  const dropped = new Set(faults.drop);
  const duplicated = new Set(faults.duplicate);
  return order
    .filter((index) => !dropped.has(index))
    .flatMap((index) => {
      const signal = signals[index];
      if (signal === undefined) {
        return [];
      }
      return duplicated.has(index) ? [signal, signal] : [signal];
    });
};
