import { Effect } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { CS_SEED_SOURCE } from '../../scripts/build-cs-morphology.mts';
import { mergeCsSources, renderCsSourceTsv } from '../../scripts/convert-cs-lexicon-sources.mts';
import { buildCsLexiconData } from '../../src/search/lexical/morphology/cs-lexicon.ts';

describe('Czech lexicon source converter', () => {
  it('renders a sorted TSV with distinct forms and a negated column only when present', () => {
    const rendered = renderCsSourceTsv(
      [
        { forms: ['svítí', 'svítit', 'svítí'], lemma: 'svítit', negated: ['nesvítí'], pos: 'verb' },
        { forms: ['lampy', 'lampa'], lemma: 'lampa', negated: [], pos: 'noun' },
      ],
      'fixture',
    );
    expect(rendered).toBe('# fixture\nlampa\tnoun\tlampa lampy\nsvítit\tverb\tsvítit svítí\tnesvítí\n');
  });

  it('merges rows by lemma and part of speech and leaves seed and Majka keys out of the supplement', () => {
    const merged = mergeCsSources({
      majka: [
        { forms: ['židlemi'], lemma: 'židle', negated: [], pos: 'noun' },
        { forms: ['lampa', 'lampy'], lemma: 'lampa', negated: [], pos: 'noun' },
      ],
      seed: CS_SEED_SOURCE,
      wiktionary: [
        { forms: ['lampa', 'lampou'], lemma: 'lampa', negated: [], pos: 'noun' },
        { forms: ['pohovka'], lemma: 'pohovka', negated: [], pos: 'noun' },
        { forms: ['pohovky'], lemma: 'pohovka', negated: [], pos: 'noun' },
        { forms: ['židle'], lemma: 'židle', negated: [], pos: 'noun' },
        { forms: ['stolem'], lemma: 'stůl', negated: [], pos: 'noun' },
      ],
    });
    expect(merged).toEqual({
      source: [{ forms: ['lampa', 'lampy'], lemma: 'lampa', negated: [], pos: 'noun' }],
      supplement: [{ forms: ['pohovka', 'pohovky'], lemma: 'pohovka', negated: [], pos: 'noun' }],
    });
  });

  it.effect('builds a full lexicon from the merged fixture sources', () =>
    Effect.gen(function* buildMergedSources() {
      const { source, supplement } = mergeCsSources({
        majka: [
          { forms: ['židlemi'], lemma: 'židle', negated: [], pos: 'noun' },
          { forms: ['lampa', 'lampy'], lemma: 'lampa', negated: [], pos: 'noun' },
        ],
        seed: CS_SEED_SOURCE,
        wiktionary: [
          { forms: ['lampa', 'lampou'], lemma: 'lampa', negated: [], pos: 'noun' },
          { forms: ['pohovka'], lemma: 'pohovka', negated: [], pos: 'noun' },
          { forms: ['pohovky'], lemma: 'pohovka', negated: [], pos: 'noun' },
        ],
      });
      const data = yield* buildCsLexiconData({
        coverage: 'full',
        sourceDate: '2026-12-19',
        sources: [CS_SEED_SOURCE, renderCsSourceTsv(source, 's'), renderCsSourceTsv(supplement, 'w')],
      });
      expect(data.lexemes).toContain('lampa:noun:1');
      expect(data.lexemes).toContain('pohovka:noun:1');
      expect(data.lexemes).toContain('židle:noun:1');
    }),
  );
});
