import { Context, Effect, Layer, Semaphore } from 'effect';

import type { MorphologyLexicon } from '../../structured/model.ts';
import { StructuredMorphologyLexicons } from '../../structured/model.ts';
import { LexicalAnalyzerUnavailable } from '../analyzer-unavailable.ts';
import { MorphologyDictionary } from '../contracts.ts';
import type { MorphologyDictionaryPort, MorphologyIdentity } from '../contracts.ts';
import { CS_LEXICON_DATA_V1 } from './cs-data-v1.ts';
import { CS_LEXICON_META_V2 } from './cs-data-v2-meta.ts';
import { CS_LEXICON_PACK_V2 } from './cs-data-v2.ts';
import { unpackCsLexicon } from './cs-lexicon-pack.ts';
import type { CsLexiconMetadata } from './cs-lexicon-pack.ts';
import {
  CS_MORPHOLOGY_ANALYZER_ID,
  CS_MORPHOLOGY_ANALYZER_VERSION,
  CS_MORPHOLOGY_DICTIONARY_ID,
  readCsLexicon,
} from './cs-lexicon.ts';
import type { CsLexicon, CsLexiconData, CsLexiconRead, CsLexiconVersion } from './cs-lexicon.ts';

/**
 * Every data version this build can load, oldest first; the last one is current. A superseded
 * version stays here until no active generation was built with it, so a dictionary upgrade does
 * not close reads while the new generation rebuilds. The backend federation remote runs from fetched bytes
 * and cannot read files beside the module. Bundling the data as generated TypeScript modules also
 * lets the Lean Core check follow each import to prove which host loads it.
 */
export const CS_LEXICON_DATA_VERSIONS: readonly [CsLexiconVersion, ...CsLexiconVersion[]] = [
  CS_LEXICON_DATA_V1,
  CS_LEXICON_META_V2,
];

type LoadedCsLexicon =
  | { readonly kind: 'loaded'; readonly lexicon: CsLexicon }
  | { readonly kind: 'invalid'; readonly reason: string };

const toLoaded = (read: CsLexiconRead): LoadedCsLexicon =>
  read.kind === 'loaded' ? read : { kind: 'invalid', reason: `cs-lexicon-${read.code}` };

const dataVersionsOf = ([first, ...rest]: readonly [CsLexiconVersion, ...CsLexiconVersion[]]): readonly [
  string,
  ...string[],
] => [first.dataVersion, ...rest.map(({ dataVersion }) => dataVersion)];

/** The port over one loaded lexicon: a listed form reports its lexemes, any other form is unknown. */
const attestedDictionary = (lexicon: CsLexicon): MorphologyDictionaryPort => ({
  analyze: ({ normalizedSurface }) => {
    const [first, ...rest] = lexicon.lookup(normalizedSurface).flatMap((id) => lexicon.lexemeKeys.slice(id, id + 1));
    return Effect.succeed(
      first === undefined ? { kind: 'unknown' } : { kind: 'attested', lexemeIds: [first, ...rest] },
    );
  },
  readiness: { identity: lexicon.identity, kind: 'ready' },
});

/** Data that does not load is reported, never replaced by matching without morphology. */
const unavailableDictionary = (reason: string): MorphologyDictionaryPort => ({
  analyze: () => Effect.fail(new LexicalAnalyzerUnavailable({ code: 'missing-dictionary' })),
  readiness: { kind: 'unavailable', reason },
});

export interface CsMorphologyLexiconSet {
  /** The current data version, read when the set is made: the dictionary port serves it. */
  readonly current: LoadedCsLexicon;
  /** Data versions that have been read so far, in the order they were first needed. */
  readonly initialized: () => readonly string[];
  /** The lexicon of one data version, read on first use and kept; `undefined` = not loadable. */
  readonly lexiconOf: (dataVersion: string) => CsLexicon | undefined;
}

const lexiconSet = (
  dataVersions: readonly [string, ...string[]],
  memo: Map<string, LoadedCsLexicon>,
  load: (dataVersion: string) => LoadedCsLexicon,
): CsMorphologyLexiconSet => {
  const readVersion = (dataVersion: string): LoadedCsLexicon => {
    const known = memo.get(dataVersion);
    if (known !== undefined) {
      return known;
    }
    const loaded = load(dataVersion);
    memo.set(dataVersion, loaded);
    return loaded;
  };
  return {
    current: readVersion(dataVersions.at(-1) ?? dataVersions[0]),
    initialized: () => [...memo.keys()],
    lexiconOf: (dataVersion) => {
      const loaded = dataVersions.includes(dataVersion) ? readVersion(dataVersion) : undefined;
      return loaded?.kind === 'loaded' ? loaded.lexicon : undefined;
    },
  };
};

/**
 * Reads only the current version. A superseded version is read when a profile with its identity
 * is first resolved, so a version nobody uses costs nothing.
 */
export const loadCsMorphologyLexicons = Effect.fn('CoreSearch.morphology.loadCsMorphologyLexicons')(
  function* loadCsMorphologyLexicons(versions: readonly [CsLexiconData, ...CsLexiconData[]]) {
    return yield* Effect.sync(() =>
      lexiconSet(dataVersionsOf(versions), new Map(), (dataVersion) => {
        const data = versions.findLast((candidate) => candidate.dataVersion === dataVersion);
        return data === undefined ? { kind: 'invalid', reason: 'cs-lexicon-data' } : toLoaded(readCsLexicon(data));
      }),
    );
  },
);

/** Shipped versions held as data modules; each is read synchronously the first time it is needed. */
const shippedModules: ReadonlyMap<string, CsLexiconData> = new Map([
  [CS_LEXICON_DATA_V1.dataVersion, CS_LEXICON_DATA_V1],
]);

interface ShippedPack {
  readonly input: unknown;
  readonly metadata: CsLexiconMetadata;
}

/**
 * Shipped versions held as packs. Unpacking is asynchronous on every host, so a pack is unpacked
 * when the shipped set is first loaded.
 */
const shippedPacks: ReadonlyMap<string, ShippedPack> = new Map([
  [CS_LEXICON_META_V2.dataVersion, { input: CS_LEXICON_PACK_V2, metadata: CS_LEXICON_META_V2 }],
]);

const shippedLoads = new Map<string, LoadedCsLexicon>();
const shippedDataVersions = dataVersionsOf(CS_LEXICON_DATA_VERSIONS);

/** One permit: loads that start together wait for one unpack instead of each decoding the data. */
const shippedUnpacking = Semaphore.makeUnsafe(1);

const unpackShippedPacks = (memo: Map<string, LoadedCsLexicon>): Effect.Effect<void> =>
  Effect.forEach(
    [...shippedPacks],
    ([dataVersion, { input, metadata }]) =>
      memo.has(dataVersion)
        ? Effect.void
        : unpackCsLexicon(input, metadata).pipe(
            Effect.tap((read) => Effect.sync(() => memo.set(dataVersion, toLoaded(read)))),
          ),
    { concurrency: 1, discard: true },
  );

/**
 * Shipped data cannot change while the process runs, so each version is decoded and validated at
 * most once per process, and nothing request-specific is kept. A version with no shipped data
 * loads as `{ kind: 'invalid', reason: 'cs-lexicon-data' }`.
 */
export const loadShippedCsMorphologyLexicons: Effect.Effect<CsMorphologyLexiconSet> = shippedUnpacking
  .withPermits(1)(unpackShippedPacks(shippedLoads))
  .pipe(
    Effect.map(() =>
      lexiconSet(shippedDataVersions, shippedLoads, (dataVersion) => {
        const data = shippedModules.get(dataVersion);
        return data === undefined ? { kind: 'invalid', reason: 'cs-lexicon-data' } : toLoaded(readCsLexicon(data));
      }),
    ),
    Effect.withSpan('CoreSearch.morphology.loadShippedCsMorphologyLexicons'),
  );

export const csMorphologyDictionary = ({ current }: CsMorphologyLexiconSet): MorphologyDictionaryPort =>
  current.kind === 'loaded' ? attestedDictionary(current.lexicon) : unavailableDictionary(current.reason);

/** Exact identity in all four parts, including a superseded data version that still loads. */
export const resolveCsMorphologyLexicon = (
  { lexiconOf }: CsMorphologyLexiconSet,
  identity: MorphologyIdentity,
): MorphologyLexicon | undefined =>
  identity.analyzerId === CS_MORPHOLOGY_ANALYZER_ID &&
  identity.analyzerVersion === CS_MORPHOLOGY_ANALYZER_VERSION &&
  identity.dictionaryId === CS_MORPHOLOGY_DICTIONARY_ID
    ? lexiconOf(identity.dictionaryVersion)
    : undefined;

const layerOf = (
  load: Effect.Effect<CsMorphologyLexiconSet>,
): Layer.Layer<MorphologyDictionary | StructuredMorphologyLexicons> =>
  Layer.effectContext(
    load.pipe(
      Effect.map((set) =>
        Context.make(MorphologyDictionary, csMorphologyDictionary(set)).pipe(
          Context.add(StructuredMorphologyLexicons, {
            resolve: (identity) => resolveCsMorphologyLexicon(set, identity),
          }),
        ),
      ),
    ),
  );

/** Both search paths share one loaded Czech lexicon set, built once by a single layer. */
export const czechMorphologyDictionaryLayer = (
  versions: readonly [CsLexiconData, ...CsLexiconData[]],
): Layer.Layer<MorphologyDictionary | StructuredMorphologyLexicons> => layerOf(loadCsMorphologyLexicons(versions));

export const CzechMorphologyDictionaryLive = layerOf(loadShippedCsMorphologyLexicons);
