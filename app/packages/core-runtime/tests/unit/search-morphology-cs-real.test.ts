import { Effect, Layer } from 'effect';
import { expect, it } from 'effect-rstest';

import { MorphologyDictionary } from '../../src/search/lexical/contracts.ts';
import { CS_LEXICON_DATA_V1 } from '../../src/search/lexical/morphology/cs-data-v1.ts';
import { CS_LEXICON_META_V2 } from '../../src/search/lexical/morphology/cs-data-v2-meta.ts';
import {
  CS_LEXICON_DATA_VERSIONS,
  CzechMorphologyDictionaryLive,
  loadShippedCsMorphologyLexicons,
} from '../../src/search/lexical/morphology/live.ts';
import { normalizeLexicalText } from '../../src/search/lexical/text.ts';

const analyzeReal = Effect.fn('MorphologyCsRealTest.analyze')(function* analyze(surface: string) {
  const dictionary = yield* MorphologyDictionary;
  return yield* dictionary.analyze({
    actualLanguage: 'cs',
    normalizedSurface: normalizeLexicalText(surface),
    surface,
  });
});

const lexemesOf = Effect.fn('MorphologyCsRealTest.lexemesOf')(function* lexemesOf(word: string) {
  const analysis = yield* analyzeReal(word);
  return analysis.kind === 'unknown' ? [] : analysis.lexemeIds;
});

const shopNouns: readonly { readonly base: string; readonly forms: readonly string[] }[] = [
  { base: 'dřevo', forms: ['dřeva', 'dřevem', 'dřevu'] },
  { base: 'lampa', forms: ['lampy', 'lampě', 'lampu', 'lampou', 'lampami', 'lampách'] },
  { base: 'pohovka', forms: ['pohovky', 'pohovce', 'pohovkou', 'pohovkami'] },
  { base: 'šroub', forms: ['šroubu', 'šrouby', 'šroubů', 'šroubem'] },
  { base: 'kabel', forms: ['kabelu', 'kabely', 'kabelů', 'kabelem'] },
  { base: 'židle', forms: ['židli', 'židlí', 'židlemi'] },
  { base: 'stůl', forms: ['stolu', 'stolem', 'stoly', 'stolech'] },
];

const checkShippedWords = Effect.gen(function* checkShippedWords() {
  const { readiness } = yield* MorphologyDictionary;
  expect(readiness).toMatchObject({ identity: { dictionaryVersion: CS_LEXICON_META_V2.dataVersion }, kind: 'ready' });
  for (const { base, forms } of shopNouns) {
    for (const word of [base, ...forms]) {
      expect(yield* lexemesOf(word), word).toContain(`${base}:noun:1`);
    }
  }
  for (const word of ['kovový', 'kovová', 'kovových']) {
    expect(yield* lexemesOf(word), word).toContain('kovový:adjective:1');
  }
  for (const word of ['svítit', 'svítí']) {
    expect(yield* lexemesOf(word), word).toContain('svítit:verb:1');
  }
  expect(yield* analyzeReal('qwzxtrb')).toEqual({ kind: 'unknown' });
  const wooden = yield* lexemesOf('dřevěné');
  expect(wooden).toContain('dřevěný:adjective:1');
  expect(wooden).not.toContain('dřevo:noun:1');
});

it.effect('shares one cold Czech dictionary across concurrent loads, warm reads and the live analyzer', () =>
  Effect.gen(function* shippedDictionary() {
    // Start both loads before the live layer can warm the process-wide cache.
    const [first, concurrent] = yield* Effect.all([loadShippedCsMorphologyLexicons, loadShippedCsMorphologyLexicons], {
      concurrency: 'unbounded',
    });
    const warm = yield* loadShippedCsMorphologyLexicons;
    if (first.current.kind !== 'loaded' || concurrent.current.kind !== 'loaded' || warm.current.kind !== 'loaded') {
      expect.unreachable('The shipped Czech dictionary must load');
    }
    const { lexicon } = first.current;
    expect(concurrent.current.lexicon).toBe(lexicon);
    expect(warm.current.lexicon).toBe(lexicon);
    expect(first.initialized()).toEqual([CS_LEXICON_META_V2.dataVersion]);
    expect(CS_LEXICON_META_V2).toMatchObject({
      coverage: 'full',
      dataVersion: '2026-12-19.f862df65',
      foldedForms: 519_313,
      lexemes: 52_645,
    });
    expect(lexicon.coverage).toMatchObject({
      foldedForms: CS_LEXICON_META_V2.foldedForms,
      kind: 'full',
      lexemes: CS_LEXICON_META_V2.lexemes,
    });
    expect(lexicon.identity.dictionaryVersion).toBe(CS_LEXICON_META_V2.dataVersion);
    expect(CS_LEXICON_DATA_VERSIONS.map((version) => version.dataVersion).slice(-2)).toEqual([
      CS_LEXICON_DATA_V1.dataVersion,
      CS_LEXICON_META_V2.dataVersion,
    ]);
    const previous = first.lexiconOf(CS_LEXICON_DATA_V1.dataVersion);
    expect(previous?.identity.dictionaryVersion).toBe(CS_LEXICON_DATA_V1.dataVersion);
    expect(warm.lexiconOf(CS_LEXICON_DATA_V1.dataVersion)).toBe(previous);
    const context = yield* Layer.build(CzechMorphologyDictionaryLive);
    yield* checkShippedWords.pipe(Effect.provideContext(context));
  }),
);
