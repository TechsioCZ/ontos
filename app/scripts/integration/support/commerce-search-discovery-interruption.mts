import { Effect, Schema } from 'effect';
import type { HttpClient } from 'effect/http';
import { servingRevision } from './commerce-search-discovery-host-assertions.mts';
import { verifyDiscoveryLossWire } from './commerce-search-discovery-loss-wire.mts';

type Wire = Parameters<typeof verifyDiscoveryLossWire>[0];
type Receipt = Pick<Wire, 'catalog'> & {
  readonly interruptionStartRevision: string;
  readonly inventoryStartRevision: string;
};
const Proof = Schema.ObjectKeyword.pipe(Schema.brand('DiscoveryInterruptionProof'));
export type DiscoveryInterruptionProof = typeof Proof.Type;
const receipts = new WeakMap<object, Receipt>();
export const isDiscoveryInterruptionProof = (proof: typeof Schema.Unknown.Type, input: Receipt) => {
  const saved = Schema.is(Proof)(proof) ? receipts.get(proof) : undefined;
  return (
    saved !== undefined &&
    saved.catalog === input.catalog &&
    saved.interruptionStartRevision === input.interruptionStartRevision &&
    saved.inventoryStartRevision === input.inventoryStartRevision
  );
};
const successor = (before: string, after: string) => {
  const [lane, seal, active, invalidations] = before.split(':');
  return (
    seal !== undefined &&
    active !== undefined &&
    after === `${lane}:${BigInt(seal) + 1n}:${BigInt(active) + 1n}:${invalidations}`
  );
};
const failure = () => new Error('D26: missing interrupted replacement or unexpected serving revision');
export const runDiscoveryInterruption = Effect.fnUntraced(function* interruption<E, R>(
  input: Wire,
  replace: (probe: Effect.Effect<void, Error, HttpClient.HttpClient>) => Effect.Effect<string, E, R>,
) {
  const { catalog, projectionRevision: interruptionStartRevision } = input;
  if (!servingRevision(interruptionStartRevision)) {
    return yield* Effect.fail(failure());
  }
  const correlations = new Set<string>();
  const original = verifyDiscoveryLossWire(input, 200, correlations);
  yield* original;
  const inventoryStartRevision = yield* replace(original);
  if (correlations.size !== 6 || !successor(interruptionStartRevision, inventoryStartRevision)) {
    return yield* Effect.fail(failure());
  }
  yield* verifyDiscoveryLossWire({ ...input, projectionRevision: inventoryStartRevision }, 200, correlations);
  const interruptionProof = Proof.make(Object.freeze({}));
  receipts.set(interruptionProof, { catalog, interruptionStartRevision, inventoryStartRevision });
  return { interruptionProof, interruptionStartRevision, inventoryStartRevision };
});
