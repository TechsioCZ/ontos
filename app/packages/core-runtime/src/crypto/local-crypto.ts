import { Effect } from 'effect';

/**
 * One step of cryptography this process computes itself: verifying or signing with a key it holds, importing or deriving
 * one. The runtime hands it over as a Promise, but nothing outside the process takes part, so it has no time limit. A
 * busy process delivers the finished answer late, and its own timer would fire first and refuse a valid caller.
 *
 * Never for a step that can wait for something else, such as fetching a key: that one keeps a limit of its own.
 */
export const localCrypto = <Value, Failure>(step: {
  readonly catch: (cause: unknown) => Failure;
  readonly try: () => PromiseLike<Value>;
}): Effect.Effect<Value, Failure> =>
  // oxlint-disable-next-line effect-native/require-timeout-on-external-effect -- Nothing external to wait for: a limit here refuses valid callers of a busy process; remove-when: the rule can tell local WebCrypto from external work.
  Effect.tryPromise(step);
