import { Schema } from 'effect';
import { roundMillis } from './runtime-observability-model.mts';

/** One server bundle import as Ultramodern's render resources publish it: actual imports, never asset or API guesses. */
export const RenderBundleSampleSchema = Schema.Struct({
  durationMs: Schema.Number,
  filepath: Schema.String,
  outcome: Schema.Literals(['loaded', 'failed']),
  triggerPath: Schema.String,
});
export type RenderBundleSample = typeof RenderBundleSampleSchema.Type;

/** What a request can be the first of for its owner, named as the event that reports it. */
const OwnerFirstSchema = Schema.Literals(['owner.first-request', 'owner.first-read']);
type OwnerFirst = typeof OwnerFirstSchema.Type;

export const createOwnerWarmState = () => {
  const owners = new Map<
    string,
    { requests: number; ssrBundleFailures: number; ssrBundleLoads: number; ssrBundleTotalMs: number }
  >();
  const read = new Set<string>();
  const register = (owner: string) => {
    let state = owners.get(owner);
    if (state === undefined) {
      state = { requests: 0, ssrBundleFailures: 0, ssrBundleLoads: 0, ssrBundleTotalMs: 0 };
      owners.set(owner, state);
    }
    return state;
  };
  return {
    bundle: (owner: string, sample: RenderBundleSample) => {
      const state = register(owner);
      state.ssrBundleLoads += sample.outcome === 'loaded' ? 1 : 0;
      state.ssrBundleFailures += sample.outcome === 'failed' ? 1 : 0;
      state.ssrBundleTotalMs += sample.durationMs;
    },
    register,
    /** Counts the request and returns what it is the owner's first of, for the caller to report once it finishes. */
    request: (owner: string, pathname: string) => {
      const state = register(owner);
      state.requests += 1;
      const firsts: OwnerFirst[] = state.requests === 1 ? ['owner.first-request'] : [];
      if (!read.has(owner) && /\/(?:reads\/|native-render)/u.test(pathname)) {
        read.add(owner);
        firsts.push('owner.first-read');
      }
      return firsts;
    },
    snapshot: () =>
      [...owners].map(([owner, state]) => ({
        owner,
        ...state,
        ssrBundleTotalMs: roundMillis(state.ssrBundleTotalMs),
      })),
  };
};

/** State is local to each hosted process, shared only by its infrastructure driver. */
export const ownerWarmState = createOwnerWarmState();

export const OwnerWarmStateSchema = Schema.Array(
  Schema.Struct({
    owner: Schema.String,
    requests: Schema.Number,
    ssrBundleFailures: Schema.Number,
    ssrBundleLoads: Schema.Number,
    ssrBundleTotalMs: Schema.Number,
  }),
);
