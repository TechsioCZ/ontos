import { Effect, Schema } from 'effect';
import type { Redacted } from 'effect';
import { isDiscoveryCursorProof, isDiscoveryRevocationProof } from './commerce-search-discovery-cursor.mts';
import type { DiscoveryCursorProof, DiscoveryRevocationProof } from './commerce-search-discovery-cursor.mts';
import { isDiscoveryDetailProof } from './commerce-search-discovery-detail.mts';
import type { DiscoveryDetailProof } from './commerce-search-discovery-detail.mts';
import { isDiscoveryLexicalProof, observeRecoveredLexical } from './commerce-search-discovery-lexical.mts';
import type { DiscoveryLexicalProof } from './commerce-search-discovery-lexical.mts';
import { isDiscoveryRecoveryProof } from './commerce-search-discovery-recovery.mts';
import type { DiscoveryRecoveryProof } from './commerce-search-discovery-recovery.mts';

type Before = Parameters<typeof isDiscoveryLexicalProof>[1] & {
  readonly cursorProof: DiscoveryCursorProof;
  readonly detailProof: DiscoveryDetailProof;
  readonly lexicalProof: DiscoveryLexicalProof;
  readonly revocationProof: DiscoveryRevocationProof;
};
type Recovery = Parameters<typeof isDiscoveryRecoveryProof>[1];
type Result = Pick<Recovery, 'recoveredRevision' | 'recoveredEnglishRevision'> & {
  readonly recoveryProof: DiscoveryRecoveryProof;
};
type Original = Before & Omit<Recovery, keyof Result>;
type Receipt = Original & Result;
interface Controls<E, R> {
  readonly guest: Effect.Effect<{ readonly bearer: Redacted.Redacted; readonly d24BaseUrl: string }, E, R>;
  readonly observeDenied: Effect.Effect<string, Error>;
  readonly observeRecovered: (result: Result) => Effect.Effect<readonly [string, string], Error>;
  readonly recover: Effect.Effect<Result, E, R>;
  readonly rejectLateAllow: Effect.Effect<void, Error>;
}
const Proof = Schema.ObjectKeyword.pipe(Schema.brand('DiscoveryRestrictionProof'));
export type DiscoveryRestrictionProof = typeof Proof.Type;
const receipts = new WeakMap<object, Pick<Receipt, 'lexicalProof' | 'revocationProof' | 'recoveryProof'>>();
const validBefore = (input: Before) =>
  isDiscoveryLexicalProof(input.lexicalProof, input) &&
  isDiscoveryCursorProof(input.cursorProof, input.catalog, input.projectionRevision, input.configurationProof) &&
  isDiscoveryDetailProof(input.detailProof, input.catalog, input.projectionRevision) &&
  isDiscoveryRevocationProof(input.revocationProof, input.cursorProof, input.detailProof);
export const isDiscoveryRestrictionProof = (proof: typeof Schema.Unknown.Type, input: Receipt) => {
  const saved = Schema.is(Proof)(proof) ? receipts.get(proof) : undefined;
  return (
    saved !== undefined &&
    saved.lexicalProof === input.lexicalProof &&
    saved.revocationProof === input.revocationProof &&
    saved.recoveryProof === input.recoveryProof &&
    validBefore(input) &&
    isDiscoveryRecoveryProof(input.recoveryProof, input)
  );
};
const invalid = () => new Error('D26: unverified visibility restriction across recovery');
const validEpoch = Schema.is(Schema.String.check(Schema.isUUID(), Schema.isLowercased()));
// A delayed command must neither change the owner's fence nor make it into either replacement publication.
export const runDiscoveryRestriction = Effect.fnUntraced(function* restriction<E, R>(
  input: Original,
  controls: Controls<E, R>,
) {
  if (!validBefore(input)) {
    return yield* Effect.fail(invalid());
  }
  const epoch = yield* controls.observeDenied;
  if (!validEpoch(epoch)) {
    return yield* Effect.fail(invalid());
  }
  yield* controls.rejectLateAllow;
  if ((yield* controls.observeDenied) !== epoch) {
    return yield* Effect.fail(invalid());
  }
  const result = yield* controls.recover;
  if (!isDiscoveryRecoveryProof(result.recoveryProof, { ...input, ...result })) {
    return yield* Effect.fail(invalid());
  }
  const guest = yield* controls.guest;
  const verify = Effect.gen(function* verify() {
    const epochs = yield* controls.observeRecovered(result);
    if (epochs.length !== 2 || epochs[0] !== epoch || epochs[1] !== epoch) {
      yield* Effect.fail(invalid());
    }
  });
  yield* verify;
  yield* observeRecoveredLexical({
    ...guest,
    catalog: input.catalog,
    englishProjectionRevision: result.recoveredEnglishRevision,
    limitProductIds: input.limitProductIds,
    projectionRevision: result.recoveredRevision,
  });
  yield* verify;
  const restrictionProof = Proof.make(Object.freeze({}));
  receipts.set(restrictionProof, {
    lexicalProof: input.lexicalProof,
    recoveryProof: result.recoveryProof,
    revocationProof: input.revocationProof,
  });
  return { ...result, restrictionProof };
});
