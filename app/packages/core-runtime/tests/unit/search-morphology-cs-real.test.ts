import { Effect } from 'effect';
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
  { base: 'lampa', forms: ['lampy', 'lampě', 'lampu', 'lampou', 'lampami', 'lampách'] },
  { base: 'pohovka', forms: ['pohovky', 'pohovce', 'pohovkou', 'pohovkami'] },
  { base: 'šroub', forms: ['šroubu', 'šrouby', 'šroubů', 'šroubem'] },
  { base: 'kabel', forms: ['kabelu', 'kabely', 'kabelů', 'kabelem'] },
  { base: 'židle', forms: ['židli', 'židlí', 'židlemi'] },
  { base: 'stůl', forms: ['stolu', 'stolem', 'stoly', 'stolech'] },
];

it.layer(CzechMorphologyDictionaryLive)('Czech morphology on the shipped dictionary', (suite) => {
  suite.effect('is ready for the shipped data version with full coverage', () =>
    Effect.gen(function* reportReadiness() {
      const { readiness } = yield* MorphologyDictionary;
      expect(readiness.kind).toBe('ready');
      if (readiness.kind === 'ready') {
        expect(readiness.identity.dictionaryVersion).toBe(CS_LEXICON_META_V2.dataVersion);
      }
      const set = yield* loadShippedCsMorphologyLexicons;
      expect(set.current.kind).toBe('loaded');
      if (set.current.kind === 'loaded') {
        expect(set.current.lexicon.coverage.kind).toBe('full');
      }
    }),
  );

  suite.effect('the shipped data file holds the converted dictionary', () =>
    Effect.gen(function* shippedDataFileCounts() {
      expect(CS_LEXICON_META_V2).toMatchObject({
        coverage: 'full',
        dataVersion: '2026-12-19.f862df65',
        foldedForms: 519_313,
        lexemes: 52_645,
      });
      const set = yield* loadShippedCsMorphologyLexicons;
      expect(set.current.kind).toBe('loaded');
      if (set.current.kind === 'loaded') {
        expect(set.current.lexicon.coverage.lexemes).toBe(CS_LEXICON_META_V2.lexemes);
        expect(set.current.lexicon.coverage.foldedForms).toBe(CS_LEXICON_META_V2.foldedForms);
      }
    }),
  );

  suite.effect('loads each shipped data version once and still resolves the superseded version', () =>
    Effect.gen(function* loadShippedOnce() {
      const first = yield* loadShippedCsMorphologyLexicons;
      const second = yield* loadShippedCsMorphologyLexicons;
      const [left, right] = yield* Effect.all([loadShippedCsMorphologyLexicons, loadShippedCsMorphologyLexicons], {
        concurrency: 'unbounded',
      });
      expect(first.current.kind).toBe('loaded');
      expect(second.current.kind).toBe('loaded');
      expect(left.current.kind).toBe('loaded');
      expect(right.current.kind).toBe('loaded');
      if (
        first.current.kind === 'loaded' &&
        second.current.kind === 'loaded' &&
        left.current.kind === 'loaded' &&
        right.current.kind === 'loaded'
      ) {
        expect(first.current.lexicon).toBe(second.current.lexicon);
        expect(left.current.lexicon).toBe(first.current.lexicon);
        expect(right.current.lexicon).toBe(first.current.lexicon);
        expect(first.current.lexicon.identity.dictionaryVersion).toBe(CS_LEXICON_META_V2.dataVersion);
      }
      expect(first.lexiconOf(CS_LEXICON_DATA_V1.dataVersion)?.identity.dictionaryVersion).toBe(
        CS_LEXICON_DATA_V1.dataVersion,
      );
      expect(CS_LEXICON_DATA_VERSIONS.map((version) => version.dataVersion).slice(-2)).toEqual([
        CS_LEXICON_DATA_V1.dataVersion,
        CS_LEXICON_META_V2.dataVersion,
      ]);
    }),
  );

  suite.effect('an inflected shop word resolves to the lexeme of its base form', () =>
    Effect.gen(function* resolveShopNouns() {
      for (const { base, forms } of shopNouns) {
        expect(yield* lexemesOf(base)).toContain(`${base}:noun:1`);
        for (const form of forms) {
          expect(yield* lexemesOf(form)).toContain(`${base}:noun:1`);
        }
      }
    }),
  );

  suite.effect('a shop adjective and verb resolve their inflected forms to the base lexeme', () =>
    Effect.gen(function* resolveAdjectiveAndVerb() {
      expect(yield* lexemesOf('kovový')).toContain('kovový:adjective:1');
      expect(yield* lexemesOf('kovová')).toContain('kovový:adjective:1');
      expect(yield* lexemesOf('kovových')).toContain('kovový:adjective:1');
      expect(yield* lexemesOf('svítit')).toContain('svítit:verb:1');
      expect(yield* lexemesOf('svítí')).toContain('svítit:verb:1');
    }),
  );

  suite.effect('reports a word absent from the dictionary as unknown', () =>
    Effect.gen(function* rejectUnknown() {
      expect(yield* analyzeReal('qwzxtrb')).toEqual({ kind: 'unknown' });
      expect(yield* lexemesOf('qwzxtrb')).toEqual([]);
    }),
  );

  suite.effect('keeps dřevo and dřevěný as separate lexemes', () =>
    Effect.gen(function* separateDerivation() {
      const wooden = yield* lexemesOf('dřevěné');
      expect(wooden).toContain('dřevěný:adjective:1');
      expect(wooden).not.toContain('dřevo:noun:1');
    }),
  );
});
