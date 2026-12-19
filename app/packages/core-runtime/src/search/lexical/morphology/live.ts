import { Context, Effect, Layer, Schema } from 'effect';

import type { MorphologyLexicon } from '../../structured/model.ts';
import { StructuredMorphologyLexicons } from '../../structured/model.ts';
import { LexicalAnalyzerUnavailable } from '../analyzer-unavailable.ts';
import { MorphologyDictionary, MorphologyIdentitySchema } from '../contracts.ts';
import type { MorphologyDictionaryPort, MorphologyIdentity } from '../contracts.ts';
import { CS_LEXICON_DATA_V1 } from './cs-data-v1.ts';
import { CS_LEXICON_DATA_V2 } from './cs-data-v2.ts';
import {
  CS_MORPHOLOGY_ANALYZER_ID,
  CS_MORPHOLOGY_ANALYZER_VERSION,
  CS_MORPHOLOGY_DICTIONARY_ID,
  readCsLexicon,
} from './cs-lexicon.ts';
import type { CsLexicon, CsLexiconData } from './cs-lexicon.ts';

/**
 * Every data version this build can load, oldest first; the last one is current. A superseded
 * version stays here until no active generation was built with it, so a dictionary upgrade does
 * not close reads while the new generation rebuilds.
 */
export const CS_LEXICON_DATA_VERSIONS: readonly [CsLexiconData, ...CsLexiconData[]] = [
  CS_LEXICON_DATA_V1,
  CS_LEXICON_DATA_V2,
];

/**
 * The identity of a data version this build ships, named from its module header without decoding
 * the lookup tables, so reporting a scope's analyzer never reads a dictionary. `undefined` for a
 * version this build does not ship.
 */
export const shippedCsMorphologyIdentity = (dataVersion: string): MorphologyIdentity | undefined => {
  const data = CS_LEXICON_DATA_VERSIONS.findLast((candidate) => candidate.dataVersion === dataVersion);
  if (data === undefined) {
    return undefined;
  }
  const identity = {
    analyzerId: CS_MORPHOLOGY_ANALYZER_ID,
    analyzerVersion: CS_MORPHOLOGY_ANALYZER_VERSION,
    dictionaryId: CS_MORPHOLOGY_DICTIONARY_ID,
    dictionaryVersion: data.dataVersion,
  };
  return Schema.is(MorphologyIdentitySchema)(identity) ? identity : undefined;
};

type LoadedCsLexicon =
  | { readonly kind: 'loaded'; readonly lexicon: CsLexicon }
  | { readonly kind: 'invalid'; readonly reason: string };

const loadVersion = (data: CsLexiconData): LoadedCsLexicon => {
  const read = readCsLexicon(data);
  return read.kind === 'loaded' ? read : { kind: 'invalid', reason: `cs-lexicon-${read.code}` };
};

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

/**
 * Reads only the current version. A superseded version is read when a profile with its identity
 * is first resolved, so a version nobody uses costs nothing.
 */
export const loadCsMorphologyLexicons = Effect.fn('CoreSearch.morphology.loadCsMorphologyLexicons')(
  function* loadCsMorphologyLexicons(versions: readonly [CsLexiconData, ...CsLexiconData[]]) {
    const [first, ...rest] = versions;
    const read = new Map<string, LoadedCsLexicon>();
    const readVersion = (data: CsLexiconData): LoadedCsLexicon => {
      const known = read.get(data.dataVersion);
      if (known !== undefined) {
        return known;
      }
      const loaded = loadVersion(data);
      read.set(data.dataVersion, loaded);
      return loaded;
    };
    const set: CsMorphologyLexiconSet = {
      current: yield* Effect.sync(() => readVersion(rest.at(-1) ?? first)),
      initialized: () => [...read.keys()],
      lexiconOf: (dataVersion) => {
        const data = versions.findLast((candidate) => candidate.dataVersion === dataVersion);
        const loaded = data === undefined ? undefined : readVersion(data);
        return loaded?.kind === 'loaded' ? loaded.lexicon : undefined;
      },
    };
    return set;
  },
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

/** Both search paths share one loaded Czech lexicon set, built once by a single layer. */
export const czechMorphologyDictionaryLayer = (
  versions: readonly [CsLexiconData, ...CsLexiconData[]],
): Layer.Layer<MorphologyDictionary | StructuredMorphologyLexicons> =>
  Layer.effectContext(
    loadCsMorphologyLexicons(versions).pipe(
      Effect.map((set) =>
        Context.make(MorphologyDictionary, csMorphologyDictionary(set)).pipe(
          Context.add(StructuredMorphologyLexicons, {
            resolve: (identity) => resolveCsMorphologyLexicon(set, identity),
          }),
        ),
      ),
    ),
  );

export const CzechMorphologyDictionaryLive = czechMorphologyDictionaryLayer(CS_LEXICON_DATA_VERSIONS);
