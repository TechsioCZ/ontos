import { MorphologyIdentitySchema } from '@app/core-runtime/search/lexical/contracts';
import { tokenizeLexicalText } from '@app/core-runtime/search/lexical/text';
import { describe, expect, it } from 'effect-rstest';
import { Effect, Schema } from 'effect';

import { commerceSearchCapabilityStates } from '../../src/capabilities/registry.ts';
import { LEXICON_PARSE_OPTIONS, LexiconRuleSchema } from '../../src/configuration/lexicon/rules.ts';
import { discoveryDefaultsV1 } from '../../src/configuration/policy/defaults.ts';
import { ConfigurationScopeSchema } from '../../src/configuration/policy/schema.ts';
import { detectCodes } from '../../src/query/codes.ts';
import { planLexical, QueryUnsupported } from '../../src/query/lexical-plan.ts';
import { QueryInvalid } from '../../src/query/request.ts';

const scopeFor = (languageTag: string) =>
  Schema.decodeUnknownSync(
    ConfigurationScopeSchema,
    LEXICON_PARSE_OPTIONS,
  )({
    languageTag,
    storefrontAppId: 'kitchen-shop',
    tenantId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  });
const rule = Schema.decodeUnknownSync(LexiconRuleSchema, LEXICON_PARSE_OPTIONS);
const identity = Schema.decodeUnknownSync(
  MorphologyIdentitySchema,
  LEXICON_PARSE_OPTIONS,
)({
  analyzerId: 'czech-inflection',
  analyzerVersion: '1',
  dictionaryId: 'cs-fixture',
  dictionaryVersion: '1',
});
const analyzer = { capability: commerceSearchCapabilityStates['morphology.cs'], identity };
const cfg = {
  lexicon: [
    rule({ from: 'TV', kind: 'ONE_WAY', languageTag: 'cs', revision: '2', ruleId: 'television', to: ['televizor'] }),
    rule({ kind: 'TYPO_EXCEPTION', languageTag: 'cs', revision: '1', ruleId: 'brand', term: 'Samsung' }),
    rule({ from: 'TV', kind: 'ONE_WAY', languageTag: 'en', revision: '1', ruleId: 'tv-en', to: ['television'] }),
  ],
  options: discoveryDefaultsV1.options,
  protectedIdentityTerms: ['Panasonic', 'AB-0012'],
  scope: scopeFor('cs'),
};

const unrelated = (count: number) =>
  Array.from(
    { length: count },
    (_, index) => `unrelated${String.fromCodePoint(97 + Math.floor(index / 26), 97 + (index % 26))}`,
  );

const expectUnsupported = (failure: QueryInvalid | QueryUnsupported, code: QueryUnsupported['code']) => {
  expect(Schema.is(QueryUnsupported)(failure)).toBe(true);
  expect(failure.code).toBe(code);
};

describe('commerce lexical request planning', () => {
  it.effect('preserves the query surfaces, scoped synonym revision, and typo protections', () =>
    Effect.gen(function* mapsPolicy() {
      const plan = yield* planLexical('  TV držák  ', cfg, analyzer);
      expect(plan).toMatchObject({
        kind: 'lexical',
        query: 'TV držák',
        request: {
          policy: {
            morphology: { identity, kind: 'enabled' },
            prefix: true,
            synonyms: true,
            typo: { exceptions: ['Samsung', 'Panasonic'], kind: 'enabled', long: 2, medium: 1 },
          },
          rules: [{ active: true, from: 'TV', kind: 'directed', ref: 'television', revision: '2', to: ['televizor'] }],
          scope: { actualLanguage: 'cs', consumer: 'commerce-search' },
          slots: [
            { alternatives: [{ kind: 'token', text: 'TV' }], id: 'slot-0' },
            { alternatives: [{ kind: 'token', text: 'držák' }], id: 'slot-1' },
          ],
        },
      });
    }),
  );

  it.effect('honors each Czech switch independently', () =>
    Effect.gen(function* honorsSwitches() {
      const options = { ...cfg.options, typoBudgets: { long: 1, medium: 0 } } as const;
      const typo = { exceptions: ['Samsung', 'Panasonic'], kind: 'enabled', long: 1, medium: 0 };
      const morphology = { identity, kind: 'enabled' };
      const rules = [{ from: 'TV', kind: 'directed', ref: 'television', to: ['televizor'] }];
      expect(
        yield* planLexical('židlemi', { ...cfg, options: { ...options, wordPrefixEnabled: false } }, analyzer),
      ).toMatchObject({ request: { policy: { morphology, prefix: false, synonyms: true, typo }, rules } });
      expect(
        yield* planLexical('židlemi', { ...cfg, options: { ...options, synonymsEnabled: false } }, analyzer),
      ).toMatchObject({ request: { policy: { morphology, prefix: true, synonyms: false, typo }, rules: [] } });
      expect(
        yield* planLexical('židlemi', { ...cfg, options: { ...options, typoEnabled: false } }, analyzer),
      ).toMatchObject({
        request: { policy: { morphology, prefix: true, synonyms: true, typo: { kind: 'disabled' } }, rules },
      });
      expect(
        yield* planLexical(
          'židlemi',
          { ...cfg, options: { ...options, morphologyEnabled: false } },
          { capability: { kind: 'not_installed' } },
        ),
      ).toMatchObject({
        request: { policy: { morphology: { kind: 'disabled' }, prefix: true, synonyms: true, typo }, rules },
      });
    }),
  );

  it.effect('requires both the installed Czech capability and the analyzer identity', () =>
    Effect.gen(function* requiresAnalyzer() {
      expectUnsupported(
        yield* Effect.flip(planLexical('židlemi', cfg, { capability: { kind: 'not_installed' }, identity })),
        'morphology',
      );
      expectUnsupported(
        yield* Effect.flip(planLexical('židlemi', cfg, { capability: analyzer.capability })),
        'morphology',
      );
      expect(yield* planLexical('židlemi', cfg, analyzer)).toMatchObject({
        request: { policy: { morphology: { identity, kind: 'enabled' } } },
      });
    }),
  );

  it.effect('plans English without a Czech analyzer and isolates its rule scope', () =>
    Effect.gen(function* isolatesLanguage() {
      const scope = {
        actualLanguage: 'en',
        consumer: 'commerce-search',
        storefrontId: cfg.scope.storefrontAppId,
        tenantId: cfg.scope.tenantId,
      };
      expect(
        yield* planLexical('TV', { ...cfg, scope: scopeFor('en') }, { capability: { kind: 'not_installed' } }),
      ).toMatchObject({
        request: {
          policy: { morphology: { kind: 'disabled' } },
          rules: [
            { active: true, from: 'TV', kind: 'directed', ref: 'tv-en', revision: '1', scope, to: ['television'] },
          ],
          scope,
        },
      });
    }),
  );

  it.effect('rejects unsupported locales and invalid query text with distinct errors', () =>
    Effect.gen(function* rejectsInvalidQueries() {
      expectUnsupported(
        yield* Effect.flip(planLexical('chair', { ...cfg, scope: scopeFor('de') }, analyzer)),
        'language',
      );
      yield* Effect.forEach(['x'.repeat(201), '\uD800', 'ab\u0000cd'], (query) =>
        Effect.gen(function* rejectsQuery() {
          const failure = yield* Effect.flip(planLexical(query, cfg, analyzer));
          expect(Schema.is(QueryInvalid)(failure)).toBe(true);
          expect(failure.code).toBe('commerce_search_invalid');
        }),
      );
    }),
  );

  it.effect('drops unrelated exceptions only when the scoped set cannot fit Core', () =>
    Effect.gen(function* unrelatedExceptions() {
      const fixtures = [unrelated(129), ['x'.repeat(301)]];
      const plans = yield* Effect.all(
        fixtures.map((protectedIdentityTerms) => planLexical('chair', { ...cfg, protectedIdentityTerms }, analyzer)),
      );
      const expected = { kind: 'lexical', request: { policy: { typo: { exceptions: [], kind: 'enabled' } } } };
      expect(plans).toMatchObject([expected, expected]);
    }),
  );

  it.effect('retains a protected original token and transposed typo target past 128 authored rules', () =>
    Effect.gen(function* relevantExceptions() {
      const lexicon = unrelated(128).map((term) =>
        rule({ kind: 'TYPO_EXCEPTION', languageTag: 'cs', revision: '1', ruleId: term, term }),
      );
      const queries = ['Panasonic', 'Panaosnic'];
      const plans = yield* Effect.all(
        queries.map((query) =>
          planLexical(query, { ...cfg, lexicon, protectedIdentityTerms: ['Panasonic'] }, analyzer),
        ),
      );
      const expected = { request: { policy: { typo: { exceptions: ['Panasonic'], kind: 'enabled' } } } };
      expect(plans).toMatchObject([expected, expected]);
    }),
  );

  it.effect('uses a bounded spelling for a necessary exception with an overlong surface', () =>
    Effect.gen(function* boundedException() {
      const protectedIdentityTerms = [`c${'́'.repeat(301)}hair`];
      expect(yield* planLexical('chair', { ...cfg, protectedIdentityTerms }, analyzer)).toMatchObject({
        kind: 'lexical',
        request: { policy: { typo: { exceptions: ['chair'], kind: 'enabled' } } },
      });
    }),
  );

  it.effect('drops prefix-only targets from an overflowing exception set', () =>
    Effect.gen(function* prefixTargets() {
      const query = 'panasonic';
      const protectedIdentityTerms = Array.from(
        { length: 129 },
        (_, index) => query + String.fromCodePoint(97 + Math.floor(index / 26), 97 + (index % 26)),
      );
      const options = { ...cfg.options, typoBudgets: { long: 2, medium: 1 } as const, wordPrefixEnabled: true };
      const english = { ...cfg, options, protectedIdentityTerms, scope: scopeFor('en') };
      expect(yield* planLexical(query, english, analyzer)).toMatchObject({
        request: { policy: { typo: { exceptions: [], kind: 'enabled' } } },
      });
      expectUnsupported(
        yield* Effect.flip(
          planLexical(query, { ...english, options: { ...options, wordPrefixEnabled: false } }, analyzer),
        ),
        'typo-exceptions',
      );
      expect(yield* planLexical(`${query} panasoniba`, english, analyzer)).toMatchObject({
        request: { policy: { typo: { exceptions: expect.arrayContaining(['panasonicaa']), kind: 'enabled' } } },
      });
    }),
  );

  it.effect('drops targets outside the Core typo vocabulary from an overflowing exception set', () =>
    Effect.gen(function* outOfVocabularyTargets() {
      const query = 'a'.repeat(32);
      const protectedIdentityTerms = Array.from(
        { length: 129 },
        (_, index) => query + String.fromCodePoint(97 + Math.floor(index / 26), 97 + (index % 26)),
      );
      const options = { ...cfg.options, typoBudgets: { long: 2, medium: 1 } as const, wordPrefixEnabled: false };
      const english = { ...cfg, options, protectedIdentityTerms, scope: scopeFor('en') };
      expect(yield* planLexical(query, english, analyzer)).toMatchObject({
        request: { policy: { typo: { exceptions: [], kind: 'enabled' } } },
      });
    }),
  );

  it.effect('caps distinct unprotected typo probes without dropping query slots or reachable late targets', () =>
    Effect.gen(function* cappedTypoProbes() {
      const query = 'panasonic';
      const protectedIdentityTerms = Array.from(
        { length: 129 },
        (_, index) => query + String.fromCodePoint(97 + Math.floor(index / 26), 97 + (index % 26)),
      );
      const options = { ...cfg.options, typoBudgets: { long: 2, medium: 1 } as const, wordPrefixEnabled: false };
      const english = { ...cfg, options, protectedIdentityTerms, scope: scopeFor('en') };
      const firstSeven = 'apple berry chair grape lemon mango peach';
      const ninth = `${firstSeven} table ${query}`;
      expect(yield* planLexical(ninth, english, analyzer)).toMatchObject({
        request: {
          policy: { typo: { exceptions: [], kind: 'enabled' } },
          slots: ninth.split(' ').map((text) => ({ alternatives: [{ kind: 'token', text }] })),
        },
      });
      yield* Effect.forEach(
        [
          { config: english, text: `${firstSeven} ${query} table` },
          { config: english, text: `${firstSeven} apple ${query}` },
          { config: { ...english, protectedIdentityTerms: ['apple', ...protectedIdentityTerms] }, text: ninth },
        ],
        ({ config, text }) =>
          Effect.gen(function* refusesOverflow() {
            expectUnsupported(yield* Effect.flip(planLexical(text, config, analyzer)), 'typo-exceptions');
          }),
      );
      expect(
        yield* planLexical(
          `${firstSeven} table chairs`,
          {
            ...english,
            protectedIdentityTerms: ['chairs', ...protectedIdentityTerms],
          },
          analyzer,
        ),
      ).toMatchObject({
        request: { policy: { typo: { exceptions: ['chairs'], kind: 'enabled' } } },
      });
    }),
  );

  it.effect('drops a protected original with no typo budget when exceptions overflow', () =>
    Effect.gen(function* zeroBudgetOriginal() {
      const query = 'panasonic';
      const shortTerm = 'tv';
      const reachable = Array.from(
        { length: 128 },
        (_, index) => query + String.fromCodePoint(97 + Math.floor(index / 26), 97 + (index % 26)),
      );
      const options = { ...cfg.options, typoBudgets: { long: 2, medium: 1 } as const, wordPrefixEnabled: false };
      const english = { ...cfg, options, protectedIdentityTerms: [shortTerm, ...reachable], scope: scopeFor('en') };
      expect(yield* planLexical(`${shortTerm} ${query}`, english, analyzer)).toMatchObject({
        request: { policy: { typo: { exceptions: reachable, kind: 'enabled' } } },
      });
    }),
  );

  it.effect('uses an expandable query spelling when the folded exception contains punctuation', () =>
    Effect.gen(function* punctuationFold() {
      const query = 'chaĿir';
      const protectedIdentityTerms = [`${query}${'́'.repeat(301)}`];
      const plan = yield* planLexical(query, { ...cfg, protectedIdentityTerms }, analyzer);
      expect(plan).toMatchObject({
        request: { policy: { typo: { exceptions: [query], kind: 'enabled' } } },
      });
      if (plan.kind === 'lexical' && plan.request.policy.typo.kind === 'enabled') {
        expect(plan.request.policy.typo.exceptions.flatMap(tokenizeLexicalText)).toMatchObject([
          { expandable: true, normalized: 'chal·ir' },
        ]);
      }
    }),
  );

  it.effect('reports an unsupported configuration when necessary exceptions still exceed Core limits', () =>
    Effect.gen(function* exceptionOverflow() {
      const query = 'panasonic';
      const protectedIdentityTerms = query.split('').flatMap((character, index) =>
        'abcdefghijklmnopqrstuvwxyz'
          .split('')
          .filter((letter) => letter !== character)
          .map((letter) => query.slice(0, index) + letter + query.slice(index + 1)),
      );
      expectUnsupported(
        yield* Effect.flip(planLexical(query, { ...cfg, protectedIdentityTerms }, analyzer)),
        'typo-exceptions',
      );
    }),
  );

  it.effect('rejects a necessary exception whose normalized token exceeds the Core bound', () =>
    Effect.gen(function* necessaryOverlongException() {
      const query = 'a'.repeat(128);
      const protectedIdentityTerms = [`${query}b`];
      const options = { ...cfg.options, wordPrefixEnabled: false };
      expectUnsupported(
        yield* Effect.flip(planLexical(query, { ...cfg, options, protectedIdentityTerms }, analyzer)),
        'typo-exceptions',
      );
    }),
  );

  it.effect('does not turn a protected phrase into per-word exceptions', () =>
    Effect.gen(function* protectsOnlyWholeTokens() {
      const lexicon = cfg.lexicon.filter((entry) => entry.kind !== 'TYPO_EXCEPTION');
      const protectedIdentityTerms = ['Samsung Galaxy', 'Panasonic'];
      expect(yield* planLexical('galaxi', { ...cfg, lexicon, protectedIdentityTerms }, analyzer)).toMatchObject({
        request: { policy: { typo: { exceptions: ['Panasonic'], kind: 'enabled' } } },
      });
      expect(detectCodes('Samsung Galaxy')).toEqual(['SAMSUNG GALAXY']);
    }),
  );

  it.effect('does not turn punctuation-only text into a lexical browse', () =>
    Effect.gen(function* handlesNoTerms() {
      expect(yield* planLexical(' ./!? ', cfg, analyzer)).toEqual({ kind: 'no-terms' });
    }),
  );

  it('probes exact normalized strings without folding accents or altering punctuation or zeros', () => {
    expect(detectCodes('  žb-0012  ')).toEqual(['ŽB-0012']);
    expect(detectCodes('AB-12 replacement')).toEqual(['AB-12 REPLACEMENT']);
    expect(detectCodes('  ab-12  ab-12  ')).toEqual(['AB-12  AB-12']);
    expect(detectCodes('   ')).toEqual([]);
  });
});
