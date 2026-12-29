import { NodeServices } from '@effect/platform-node';
import { Effect, FileSystem, Schema } from 'effect';
import { Command } from 'effect/cli';
import { expect, it } from 'effect-rstest';

import {
  CS_LEXICON_PAYLOAD_PART_LENGTH,
  CS_SEED_SOURCE,
  CS_SEED_SOURCE_DATE,
  CsMorphologyBuildFailed,
  buildCsMorphologyCommand,
  packCsLexicon,
  renderCsLexiconDataModule,
  renderCsLexiconPackModules,
} from '../../scripts/build-cs-morphology.mts';

import { LexicalAnalyzerUnavailable } from '../../src/search/lexical/analyzer-unavailable.ts';
import {
  LexicalMatchOutcomeSchema,
  MorphologyAnalysisSchema,
  MorphologyDictionary,
  MorphologyIdentitySchema,
  MorphologyReadinessSchema,
} from '../../src/search/lexical/contracts.ts';
import type {
  LexicalFieldSchema,
  LexicalPolicySchema,
  LexicalRequestSchema,
  LexicalScopeSchema,
  LexicalSlotSchema,
  LexiconRuleSchema,
} from '../../src/search/lexical/contracts.ts';
import { matchLexicalQuery } from '../../src/search/lexical/match.ts';
import { CS_LEXICON_DATA_V1 } from '../../src/search/lexical/morphology/cs-data-v1.ts';
import {
  CS_LEXICON_LIMITS,
  CsLexiconInvalid,
  buildCsLexiconData,
  loadCsLexicon,
  readCsLexicon,
} from '../../src/search/lexical/morphology/cs-lexicon.ts';
import type { CsLexiconData } from '../../src/search/lexical/morphology/cs-lexicon.ts';
import { unpackCsLexicon } from '../../src/search/lexical/morphology/cs-lexicon-pack.ts';
import {
  czechMorphologyDictionaryLayer,
  csMorphologyDictionary,
  loadCsMorphologyLexicons,
  resolveCsMorphologyLexicon,
} from '../../src/search/lexical/morphology/live.ts';
import { prepareLexicalQuery } from '../../src/search/lexical/prepare.ts';
import { normalizeLexicalText } from '../../src/search/lexical/text.ts';
import { LexicalUnsupported } from '../../src/search/lexical/unsupported.ts';
import type { CoreSearchStructuredProfileInput } from '../../src/search/structured/contracts.ts';
import {
  CoreSearchStructuredProfileSchema,
  coreSearchStructuredProfileFingerprint,
} from '../../src/search/structured/contracts.ts';
import { StructuredMorphologyLexicons } from '../../src/search/structured/model.ts';

type LexicalField = typeof LexicalFieldSchema.Encoded;
type LexicalPolicy = typeof LexicalPolicySchema.Encoded;
type LexicalRequest = typeof LexicalRequestSchema.Encoded;
type LexicalScope = typeof LexicalScopeSchema.Encoded;
type LexicalSlot = typeof LexicalSlotSchema.Encoded;
type LexiconRule = typeof LexiconRuleSchema.Encoded;

const SEED_VERSION = '2026-12-04.2c91dbec';
const seedIdentity = {
  analyzerId: 'core.cs-inflection',
  analyzerVersion: '1',
  dictionaryId: 'core.cs-inflection-lexicon',
  dictionaryVersion: SEED_VERSION,
};
const scope: Extract<LexicalScope, { consumer: 'commerce-search' }> = {
  actualLanguage: 'cs',
  consumer: 'commerce-search',
  storefrontId: 'storefront-a',
  tenantId: 'tenant-a',
};
const policy: LexicalPolicy = {
  morphology: { identity: seedIdentity, kind: 'enabled' },
  prefix: false,
  synonyms: true,
  typo: { kind: 'disabled' },
};
const slots = (...terms: readonly string[]): readonly [LexicalSlot, ...LexicalSlot[]] => {
  const [first = '', ...rest] = terms;
  return [
    { alternatives: [{ kind: 'token', text: first }], id: 'slot-0' },
    ...rest.map((text, index): LexicalSlot => ({ alternatives: [{ kind: 'token', text }], id: `slot-${index + 1}` })),
  ];
};
const request = (terms: readonly string[], overrides: Partial<LexicalRequest> = {}): LexicalRequest => ({
  policy,
  rules: [],
  scope,
  slots: slots(...terms),
  ...overrides,
});
const field = (text: string, overrides: Partial<Extract<LexicalField, { kind: 'text' }>> = {}): LexicalField => ({
  coherenceKey: 'variant-a',
  eligible: true,
  id: 'title',
  kind: 'text',
  revision: 'owner-revision-1',
  scope,
  text,
  ...overrides,
});
const tvRule: LexiconRule = {
  active: true,
  from: 'tv',
  kind: 'directed',
  ref: 'rule-tv-televizor',
  revision: 'rule-revision-1',
  scope,
  to: ['televizor'],
};
const holderRule: LexiconRule = {
  active: true,
  from: 'televizor',
  kind: 'directed',
  ref: 'rule-televizor-drzak',
  revision: 'rule-revision-1',
  scope,
  to: ['držák'],
};

/** The real matcher over the shipped lexicon, through the Live layer. */
const search = Effect.fn('MorphologyCsTest.search')(function* search(
  input: LexicalRequest,
  fields: readonly LexicalField[],
) {
  const prepared = yield* prepareLexicalQuery(input);
  const result = yield* matchLexicalQuery(prepared, fields);
  expect(Schema.is(LexicalMatchOutcomeSchema)(result)).toBe(true);
  return result;
});

const tokenKinds = (outcome: typeof LexicalMatchOutcomeSchema.Type): readonly string[] =>
  outcome.kind === 'matched'
    ? outcome.paths.flatMap(({ evidence }) => evidence.flatMap(({ tokens }) => tokens.map(({ kind }) => kind)))
    : [];
const evidenceKinds = (outcome: typeof LexicalMatchOutcomeSchema.Type): readonly string[] =>
  outcome.kind === 'matched' ? outcome.paths.flatMap(({ evidence }) => evidence.map(({ kind }) => kind)) : [];
const NO_MATCH = { kind: 'no_match' };

const analyzeSeed = Effect.fn('MorphologyCsTest.analyzeSeed')(function* analyzeSeed(surface: string) {
  const dictionary = yield* MorphologyDictionary;
  return yield* dictionary.analyze({
    actualLanguage: 'cs',
    normalizedSurface: normalizeLexicalText(surface),
    surface,
  });
});

const homonymSource = [
  '# two parts of speech share the form "ženu"; "být" and "byt" share a folded spelling',
  'žena\tnoun\tžena ženy ženě ženu ženo ženou žen ženám ženách ženami',
  '# fourth column: negated forms, a fact of the source; "nehnal" has no listed positive',
  'hnát\tverb\thnát ženu ženeš žene ženeme ženete ženou\tnehnát neženu nehnal',
  'být\tverb\tbýt jsem jsi je\tnení nejsem',
  'byt\tnoun\tbyt bytu bytem byty bytů',
  '# two meanings (rail, dormitory) with the same paradigm',
  'kolej\tnoun\tkolej koleje koleji kolejí',
  'kolej\tnoun\tkolej koleje koleji kolejí',
  '# a positive lemma that starts with "ne"',
  'nebe\tnoun\tnebe nebi nebem nebes',
].join('\n');
const homonymLexicon = Effect.gen(function* buildHomonymLexicon() {
  const data = yield* buildCsLexiconData({ coverage: 'seed', sourceDate: '2026-01-01', sources: [homonymSource] });
  return { data, lexicon: yield* loadCsLexicon(data) };
});

/** The decoded lookup size, worked out from the data text independently of the loader. */
const indexBytesOf = (data: CsLexiconData): number => {
  let previous = '';
  let codeUnits = 0;
  for (const entry of data.forms.split(' ')) {
    const shared = Number(/^\d+/u.exec(entry)?.[0]);
    previous = `${previous.slice(0, shared)}${entry.slice(String(shared).length)}`;
    codeUnits += previous.length;
  }
  const forms = data.forms.split(' ').length;
  return 2 * codeUnits + 8 * (forms + 1) + 4 * data.postings.split(/[ ,]/u).length;
};

const identityOf = Schema.decodeUnknownSync(MorphologyIdentitySchema);
const readinessOf = Schema.decodeUnknownSync(MorphologyReadinessSchema);
const attested = (lexeme: string) => ({ kind: 'attested', lexemeIds: [lexeme] });
const analysisOf = Schema.decodeUnknownSync(MorphologyAnalysisSchema);
const loadFailure = (candidate: CsLexiconData) =>
  loadCsLexicon(candidate).pipe(
    Effect.flip,
    Effect.map(({ code }) => code),
  );
const sourceFailure = (source: string, sourceDate = '2026-01-01') =>
  Effect.flip(buildCsLexiconData({ coverage: 'full', sourceDate, sources: [source] }));
/** `count` lexemes that all list the form "společný". */
const sharing = (count: number): string =>
  Array.from({ length: count }, (_, index) => {
    const lemma = `slovo${'a'.repeat(index + 1)}`;
    return `${lemma}\tnoun\tspolečný ${lemma}`;
  }).join('\n');
const fullData = (source: string) =>
  buildCsLexiconData({ coverage: 'full', sourceDate: '2026-01-01', sources: [source] });
const profile = (analyzer: CoreSearchStructuredProfileInput['analyzer']) =>
  Schema.decodeUnknownSync(CoreSearchStructuredProfileSchema)({
    analyzer,
    exactTitle: true,
    formatVersion: 2,
    language: 'cs',
    metrics: [],
    roles: [{ key: 'title', typo: true, weightClass: 'A' }],
  });

/*
 * A synthetic lexicon of a few thousand forms, generated here and never a real dictionary: stems
 * of consonant, vowel, consonant with Czech diacritics, so that stems differing only in a
 * diacritic share folded forms. Feminine nouns and adjectives use the same stems, so the noun and
 * the adjective of one stem share the form ending in "ou".
 */
const SYNTHETIC_ONSETS = ['b', 'č', 'd', 'ď', 'h', 'k', 'l', 'm', 'p', 'r', 'ř', 's', 'š', 't', 'ť', 'v', 'z', 'ž'];
const SYNTHETIC_VOWELS = ['a', 'á', 'e', 'é', 'i', 'í', 'o', 'u', 'ů', 'y'];
const SYNTHETIC_CODAS = ['b', 'd', 'k', 'l', 'm', 'p', 'r', 'ř', 's', 't', 'v', 'z'];
const NOUN_ENDINGS = ['a', 'y', 'ě', 'u', 'o', 'ou', 'ám', 'ách', 'ami'];
const ADJECTIVE_ENDINGS = ['ý', 'ého', 'ému', 'ým', 'ém', 'á', 'é', 'ou', 'í', 'ých', 'ými', 'ýma'];
const syntheticStems = SYNTHETIC_ONSETS.flatMap((onset) =>
  SYNTHETIC_VOWELS.flatMap((vowel) => SYNTHETIC_CODAS.map((coda) => `${onset}${vowel}${coda}`)),
).slice(0, 960);
const syntheticRows = [
  ...syntheticStems.map((stem) => ({ endings: NOUN_ENDINGS, lemma: `${stem}a`, pos: 'noun', stem })),
  ...syntheticStems
    .slice(0, 400)
    .map((stem) => ({ endings: ADJECTIVE_ENDINGS, lemma: `${stem}ý`, pos: 'adjective', stem })),
];
const syntheticSource = (rows: typeof syntheticRows): string =>
  rows
    .map(({ endings, lemma, pos, stem }) =>
      [lemma, pos, endings.map((ending) => `${stem}${ending}`).join(' ')].join('\t'),
    )
    .join('\n');
/** Folded form to the lexeme identities that list it, worked out without the lexicon code. */
const syntheticExpectation = (): ReadonlyMap<string, readonly string[]> => {
  const expected = new Map<string, Set<string>>();
  for (const { endings, lemma, pos, stem } of syntheticRows) {
    for (const ending of endings) {
      const form = normalizeLexicalText(`${stem}${ending}`);
      expected.set(form, (expected.get(form) ?? new Set()).add(`${lemma}:${pos}:1`));
    }
  }
  return new Map([...expected].map(([form, keys]) => [form, [...keys].toSorted()]));
};
const syntheticData = (rows = syntheticRows) =>
  buildCsLexiconData({ coverage: 'full', sourceDate: '2026-12-18', sources: [syntheticSource(rows)] });
const sizeFailure = (overrides: Partial<CsLexiconData>) => {
  const read = readCsLexicon({ ...CS_LEXICON_DATA_V1, ...overrides });
  return read.kind === 'invalid' ? read.code : 'loaded';
};
/** `count` forms that each extend the previous one by one letter, after a first form of `first` letters. */
const growingForms = (count: number, first: number): Pick<CsLexiconData, 'forms' | 'postings'> => ({
  forms: Array.from({ length: count }, (_, index) =>
    index === 0 ? `0${'a'.repeat(first)}` : `${first + index - 1}b`,
  ).join(' '),
  postings: Array.from({ length: count }, () => '0').join(' '),
});

it.layer(czechMorphologyDictionaryLayer([CS_LEXICON_DATA_V1]))('Czech morphology lexicon', (suite) => {
  suite.effect('reports the real analyzer identity, data version and seed coverage', () =>
    Effect.gen(function* reportIdentity() {
      const dictionary = yield* MorphologyDictionary;
      expect(readinessOf(dictionary.readiness)).toEqual({
        identity: seedIdentity,
        kind: 'ready',
      });
      const lexicon = yield* loadCsLexicon(CS_LEXICON_DATA_V1);
      expect(lexicon.identity).toEqual(seedIdentity);
      // 524 code units of folded forms, 75 forms and 75 lexeme ids: 2 × 524 + 8 × 76 + 4 × 75 bytes.
      expect(lexicon.coverage).toEqual({ foldedForms: 75, indexBytes: 1956, kind: 'seed', lexemes: 9 });
      expect(lexicon.lexemeKeys).toEqual([
        'držák:noun:1',
        'dětský:adjective:1',
        'dřevo:noun:1',
        'dřevěný:adjective:1',
        'polštář:noun:1',
        'stěna:noun:1',
        'stůl:noun:1',
        'televizor:noun:1',
        'židle:noun:1',
      ]);
    }),
  );

  suite.effect('serves the same current lexeme through both morphology ports', () =>
    Effect.gen(function* shareLexicon() {
      const dictionary = yield* MorphologyDictionary;
      const lexicons = yield* StructuredMorphologyLexicons;
      const readiness = readinessOf(dictionary.readiness);
      expect(readiness.kind).toBe('ready');
      const lexicon = readiness.kind === 'ready' ? lexicons.resolve(readiness.identity) : undefined;
      expect(lexicon?.identity).toEqual(readiness.kind === 'ready' ? readiness.identity : undefined);
      expect(lexicon?.lookup('zidlemi')).toEqual([8]);
      expect(lexicon?.lookup('zidle')).toEqual([8]);
      expect(yield* analyzeSeed('židlemi')).toEqual(attested('židle:noun:1'));
      expect(yield* analyzeSeed('židle')).toEqual(attested('židle:noun:1'));
    }),
  );

  suite.effect('relates the attested forms of one lexeme, with or without diacritics', () =>
    Effect.gen(function* relateForms() {
      expect(yield* analyzeSeed('židlemi')).toEqual(attested('židle:noun:1'));
      expect(yield* analyzeSeed('zidlemi')).toEqual(attested('židle:noun:1'));
      expect(yield* analyzeSeed('ŽIDLE')).toEqual(attested('židle:noun:1'));
      expect(yield* analyzeSeed('stena')).toEqual(attested('stěna:noun:1'));
      expect(yield* analyzeSeed('stěnu')).toEqual(attested('stěna:noun:1'));
      expect(yield* analyzeSeed('stěnami')).toEqual(attested('stěna:noun:1'));
      expect(yield* analyzeSeed('detskeho')).toEqual(attested('dětský:adjective:1'));
      expect(yield* analyzeSeed('stolu')).toEqual(attested('stůl:noun:1'));
      expect(yield* analyzeSeed('držácích')).toEqual(attested('držák:noun:1'));
      expect(yield* analyzeSeed('televizorů')).toEqual(attested('televizor:noun:1'));
      expect(yield* analyzeSeed('polštářích')).toEqual(attested('polštář:noun:1'));
    }),
  );

  suite.effect('gives an unknown form no identity: no suffix rule, no derivation, no negation', () =>
    Effect.gen(function* rejectUnknown() {
      const unknown = { kind: 'unknown' };
      // A regular ending on a lemma that the lexicon does not list is not guessed.
      expect(yield* analyzeSeed('lampami')).toEqual(unknown);
      expect(yield* analyzeSeed('lampa')).toEqual(unknown);
      // An ending that no paradigm of the listed lexeme attests is not derived from its stem.
      expect(yield* analyzeSeed('židlema')).toEqual(unknown);
      expect(yield* analyzeSeed('televizorový')).toEqual(unknown);
      expect(yield* analyzeSeed('stolek')).toEqual(unknown);
      expect(yield* analyzeSeed('nedětský')).toEqual(unknown);
      expect(yield* analyzeSeed('nedřevěný')).toEqual(unknown);
      expect(yield* analyzeSeed('ab-12')).toEqual(unknown);
    }),
  );

  suite.effect('keeps dřevo and dřevěný as different lexemes in both directions', () =>
    Effect.gen(function* separateDerivation() {
      const wood = yield* analyzeSeed('dřevo');
      const wooden = yield* analyzeSeed('dřevěný');
      expect(wood).toEqual({ kind: 'attested', lexemeIds: ['dřevo:noun:1'] });
      expect(wooden).toEqual({ kind: 'attested', lexemeIds: ['dřevěný:adjective:1'] });
      expect(yield* search(request(['dreveny']), [field('dřevo')])).toEqual(NO_MATCH);
      expect(yield* search(request(['dřevěného']), [field('Masivní dřevo')])).toEqual(NO_MATCH);
      expect(yield* search(request(['dřeva']), [field('Dřevěný stůl')])).toEqual(NO_MATCH);
      expect(tokenKinds(yield* search(request(['dřevěného']), [field('Dřevěný stůl')]))).toEqual(['morphology']);
    }),
  );

  suite.effect('matches inflected queries against owner text and reports morphology with its lexeme', () =>
    Effect.gen(function* matchFixtures() {
      const chairs = yield* search(request(['zidlemi']), [field('Jídelní židle')]);
      expect(chairs.kind).toBe('matched');
      if (chairs.kind === 'matched') {
        expect(chairs.paths[0].evidence[0]).toMatchObject({
          kind: 'morphology',
          tokens: [
            {
              dictionary: seedIdentity,
              kind: 'morphology',
              lexemeId: 'židle:noun:1',
              matched: 'židle',
              query: 'zidlemi',
            },
          ],
        });
      }
      expect(tokenKinds(yield* search(request(['stena']), [field('Držák na stěnu')]))).toEqual(['morphology']);
      expect(tokenKinds(yield* search(request(['stěnami']), [field('Stěna')]))).toEqual(['morphology']);
      expect(tokenKinds(yield* search(request(['drzaky']), [field('Držák na stěnu')]))).toEqual(['morphology']);
      // The same surface is direct evidence, never relabelled as morphology.
      expect(tokenKinds(yield* search(request(['zidle']), [field('Jídelní židle')]))).toEqual(['direct']);
    }),
  );

  suite.effect('matches Czech adjectives across genders and inflected neuter nouns without dropping a slot', () =>
    Effect.gen(function* genderForms() {
      const chair = field('Dětská židle');
      expect(tokenKinds(yield* search(request(['detska']), [field('Dětský stůl')]))).toEqual(['morphology']);
      expect(tokenKinds(yield* search(request(['detske', 'zidle']), [chair]))).toEqual(['morphology', 'direct']);
      expect(yield* search(request(['detskeho', 'stolu']), [chair])).toEqual(NO_MATCH);
      expect(tokenKinds(yield* search(request(['drevem']), [field('Masivní dřevo')]))).toEqual(['morphology']);
    }),
  );

  suite.effect('requires every inflected slot: dětského stolu finds dětský stůl, not dětský polštář', () =>
    Effect.gen(function* requireEverySlot() {
      const table = yield* search(request(['detskeho', 'stolu']), [field('Dětský stůl')]);
      expect(tokenKinds(table)).toEqual(['morphology', 'morphology']);
      expect(yield* search(request(['detskeho', 'stolu']), [field('Dětský polštář')])).toEqual(NO_MATCH);
      expect(yield* search(request(['dětského', 'stolu']), [field('Dětský polštář'), field('Polštáře')])).toEqual(
        NO_MATCH,
      );
    }),
  );

  suite.effect('compares one approved synonym target by inflection and keeps the synonym reason', () =>
    Effect.gen(function* synonymTarget() {
      const synonym = yield* search(request(['tv'], { rules: [tvRule] }), [field('Držák televizorů')]);
      expect(evidenceKinds(synonym)).toEqual(['synonym']);
      expect(tokenKinds(synonym)).toEqual(['morphology']);
      // Without the approved rule the abbreviation relates to nothing.
      expect(yield* search(request(['tv']), [field('Držák televizorů')])).toEqual(NO_MATCH);
      // No chaining: with tv → televizor and televizor → držák both approved, tv does not reach držák.
      const rules = [tvRule, holderRule];
      expect(yield* search(request(['tv'], { rules }), [field('Držák')])).toEqual(NO_MATCH);
      expect(yield* search(request(['tv'], { rules }), [field('Držáky na stěnu')])).toEqual(NO_MATCH);
      expect(evidenceKinds(yield* search(request(['tv'], { rules }), [field('Držák televizorů')]))).toEqual([
        'synonym',
      ]);
      // The second edge alone does relate televizor to držák, so the miss above is the missing chain.
      expect(evidenceKinds(yield* search(request(['televizor'], { rules: [holderRule] }), [field('Držák')]))).toEqual([
        'synonym',
      ]);
      expect(tokenKinds(yield* search(request(['televizory']), [field('Televizor 55')]))).toEqual(['morphology']);
    }),
  );

  suite.effect('never applies Czech morphology to an English scope', () =>
    Effect.gen(function* rejectEnglish() {
      const english: LexicalScope = { ...scope, actualLanguage: 'en' };
      const failure = yield* Effect.flip(
        search(request(['stolu'], { scope: english }), [field('stůl', { scope: english })]),
      );
      expect(failure).toBeInstanceOf(LexicalUnsupported);
    }),
  );

  suite.effect('keeps homonyms and parts of speech as separate lexemes of one folded form', () =>
    Effect.gen(function* keepHomonyms() {
      const { data, lexicon } = yield* homonymLexicon;
      expect(lexicon.lexemeKeys).toEqual([
        'byt:noun:1',
        'být:verb:1',
        'hnát:verb:1',
        'kolej:noun:1',
        'kolej:noun:2',
        'nebe:noun:1',
        'žena:noun:1',
      ]);
      expect(data.lexemes).toEqual(lexicon.lexemeKeys);
      expect(lexicon.lookup('zenu')).toEqual([2, 6]);
      expect(lexicon.lookup('byt')).toEqual([0, 1]);
      expect(lexicon.lookup('bytu')).toEqual([0]);
      expect(lexicon.lookup('jsem')).toEqual([1]);
      // Homonyms with one and the same paradigm stay two lexemes on every form.
      expect(lexicon.lookup('kolej')).toEqual([3, 4]);
      expect(lexicon.lookup('koleje')).toEqual([3, 4]);
      expect(lexicon.lookup('koleji')).toEqual([3, 4]);
      expect(lexicon.lookup('zenou')).toEqual([2, 6]);
      // Folded lookup only: the lexicon is never asked with an unfolded surface.
      expect(lexicon.lookup('ženu')).toEqual([]);
      // Negated forms are left out: regular, irregular (není) and without a listed positive (nehnal).
      expect(lexicon.lookup('nezenu')).toEqual([]);
      expect(lexicon.lookup('nehnat')).toEqual([]);
      expect(lexicon.lookup('nehnal')).toEqual([]);
      expect(lexicon.lookup('neni')).toEqual([]);
      expect(lexicon.lookup('nejsem')).toEqual([]);
      expect(data.forms).not.toMatch(/\dne(?:ni|jsem|hna|zenu)/u);
      // A positive word that starts with "ne" is an ordinary form.
      expect(lexicon.lookup('nebe')).toEqual([5]);
      expect(lexicon.lookup('nebes')).toEqual([5]);
      // Forms under three code points are not stored.
      expect(lexicon.lookup('je')).toEqual([]);
      expect(lexicon.coverage).toEqual({ foldedForms: 27, indexBytes: indexBytesOf(data), kind: 'seed', lexemes: 7 });
      const port = csMorphologyDictionary(yield* loadCsMorphologyLexicons([data]));
      expect(yield* port.analyze({ actualLanguage: 'cs', normalizedSurface: 'zenu', surface: 'ženu' })).toEqual({
        kind: 'attested',
        lexemeIds: ['hnát:verb:1', 'žena:noun:1'],
      });
      expect(yield* port.analyze({ actualLanguage: 'cs', normalizedSurface: 'neni', surface: 'není' })).toEqual({
        kind: 'unknown',
      });
    }),
  );

  suite.effect('derives the data version from the lexicon content and rejects data that does not match it', () =>
    Effect.gen(function* bindDataVersion() {
      const { data } = yield* homonymLexicon;
      expect(data.dataVersion).toMatch(/^2026-01-01\.[0-9a-f]{8}$/u);
      // Source row order is irrelevant: the result is ordered by lemma and part of speech.
      const reordered = yield* buildCsLexiconData({
        coverage: 'seed',
        sourceDate: '2026-01-01',
        sources: [homonymSource.split('\n').toReversed().join('\n')],
      });
      expect(reordered).toEqual(data);
      // Except between homonyms, which are numbered in source order.
      const homonyms = ['stát\tverb\tstát stojím', 'stát\tverb\tstát stanu'];
      const standFirst = yield* buildCsLexiconData({
        coverage: 'seed',
        sourceDate: '2026-01-01',
        sources: [homonyms.join('\n')],
      });
      const standLast = yield* buildCsLexiconData({
        coverage: 'seed',
        sourceDate: '2026-01-01',
        sources: [homonyms.toReversed().join('\n')],
      });
      expect(standFirst.lexemes).toEqual(['stát:verb:1', 'stát:verb:2']);
      expect(standLast.lexemes).toEqual(standFirst.lexemes);
      expect(standLast.dataVersion).not.toBe(standFirst.dataVersion);
      // The shipped module is exactly what the build script makes from the reviewed seed.
      expect(
        yield* buildCsLexiconData({ coverage: 'seed', sourceDate: CS_SEED_SOURCE_DATE, sources: [CS_SEED_SOURCE] }),
      ).toEqual(CS_LEXICON_DATA_V1);
      const [first = '', second = '', ...rest] = CS_LEXICON_DATA_V1.lexemes;
      expect(
        yield* loadFailure({ ...CS_LEXICON_DATA_V1, forms: CS_LEXICON_DATA_V1.forms.replace('0zidle', '0zidla') }),
      ).toBe('data-version');
      expect(yield* loadFailure({ ...CS_LEXICON_DATA_V1, lexemes: [second, first, ...rest] })).toBe('data-version');
      expect(
        yield* loadFailure({ ...CS_LEXICON_DATA_V1, postings: CS_LEXICON_DATA_V1.postings.replace('8', '7') }),
      ).toBe('data-version');
      // Coverage is part of the digest: a seed cannot be relabelled as a full lexicon.
      expect(yield* loadFailure({ ...CS_LEXICON_DATA_V1, coverage: 'full' })).toBe('data-version');
      expect(yield* loadFailure({ ...CS_LEXICON_DATA_V1, dataVersion: '2026-12-04.00000000' })).toBe('data-version');
      expect(yield* loadFailure({ ...CS_LEXICON_DATA_V1, dataVersion: 'latest' })).toBe('data-version');
      expect(yield* loadFailure({ ...CS_LEXICON_DATA_V1, dataVersion: '2026-13-04.2c91dbec' })).toBe('data-version');
    }),
  );

  suite.effect('rejects malformed source rows with the line that is wrong', () =>
    Effect.gen(function* rejectSource() {
      const row = 'stůl\tnoun\tstůl stolu';
      expect(yield* sourceFailure(`${row}\nstůl noun stolu`)).toEqual(
        new CsLexiconInvalid({ code: 'columns', line: 2, source: 0 }),
      );
      expect(yield* sourceFailure('stůl\tsubstantive\tstůl')).toEqual(
        new CsLexiconInvalid({ code: 'part-of-speech', line: 1, source: 0 }),
      );
      expect(yield* sourceFailure('psací stůl\tnoun\tstůl')).toEqual(
        new CsLexiconInvalid({ code: 'lemma', line: 1, source: 0 }),
      );
      expect(yield* sourceFailure(`\n${row}\nab-12\tnoun\tab-12`)).toEqual(
        new CsLexiconInvalid({ code: 'lemma', line: 3, source: 0 }),
      );
      expect(yield* sourceFailure('stůl\tnoun\tstůl stol-u')).toEqual(
        new CsLexiconInvalid({ code: 'form', line: 1, source: 0 }),
      );
      // A row without a forms column is a defect; a paradigm of short forms only is not (see below).
      expect(yield* sourceFailure(`${row}\nstůl\tnoun\t`)).toEqual(
        new CsLexiconInvalid({ code: 'no-forms', line: 2, source: 0 }),
      );
      expect(yield* sourceFailure(`${row}\t\textra`)).toEqual(
        new CsLexiconInvalid({ code: 'columns', line: 1, source: 0 }),
      );
      expect(yield* sourceFailure('stůl\tnoun\tstůl stolu\tnestůl ne-stůl')).toEqual(
        new CsLexiconInvalid({ code: 'form', line: 1, source: 0 }),
      );
      // One form cannot be both a positive and a negated form of its lexeme.
      expect(yield* sourceFailure('být\tverb\tbýt jsem není\tnení')).toEqual(
        new CsLexiconInvalid({ code: 'polarity', line: 1, source: 0 }),
      );
      expect(yield* sourceFailure(row, '4.12.2026')).toEqual(new CsLexiconInvalid({ code: 'source-date' }));
      expect(yield* sourceFailure(row, '2026-02-31')).toEqual(new CsLexiconInvalid({ code: 'source-date' }));
    }),
  );

  suite.effect('names the source of a defective row', () =>
    Effect.gen(function* nameSource() {
      const failure = yield* Effect.flip(
        buildCsLexiconData({
          coverage: 'seed',
          sourceDate: '2026-01-01',
          sources: [CS_SEED_SOURCE, 'kozel\tnoun\tkozel kozla', 'pes\tnoun\tpes psa\nkočka\tnoun\tkočka koč-ky'],
        }),
      );
      expect(failure).toEqual(new CsLexiconInvalid({ code: 'form', line: 2, source: 2 }));
    }),
  );

  suite.effect('never relates a negated form to its positive lexeme, also in a three-column source', () =>
    Effect.gen(function* dropNegated() {
      const lexicon = yield* loadCsLexicon(
        yield* fullData(
          [
            'být\tverb\tjsem není',
            'hnát\tverb\tženu nehnal',
            'nést\tverb\tnesu nesl nenesl',
            'nebe\tnoun\tnebe nebi nebem nebes',
            'moc\tnoun\tmoc moci mocí',
            'nemoc\tnoun\tnemoc nemoci nemocí',
          ].join('\n'),
        ),
      );
      expect(lexicon.lookup('jsem')).toEqual([0]);
      expect(lexicon.lookup('neni')).toEqual([]);
      expect(lexicon.lookup('nehnal')).toEqual([]);
      expect(lexicon.lookup('zenu')).toEqual([1]);
      expect(['nebe', 'nebi', 'nebem', 'nebes'].map(lexicon.lookup)).toEqual([[3], [3], [3], [3]]);
      expect(lexicon.lookup('nesu')).toEqual([5]);
      expect(lexicon.lookup('nesl')).toEqual([5]);
      expect(lexicon.lookup('nenesl')).toEqual([]);
      expect(lexicon.lookup('nemoc')).toEqual([4]);
      expect(lexicon.lookup('nemoci')).toEqual([4]);
      expect(lexicon.lookup('moci')).toEqual([2]);
      const port = csMorphologyDictionary(
        yield* loadCsMorphologyLexicons([yield* fullData('být\tverb\tbýt jsem nejsem')]),
      );
      expect(yield* port.analyze({ actualLanguage: 'cs', normalizedSurface: 'jsem', surface: 'jsem' })).toEqual(
        attested('být:verb:1'),
      );
      expect(yield* port.analyze({ actualLanguage: 'cs', normalizedSurface: 'nejsem', surface: 'nejsem' })).toEqual({
        kind: 'unknown',
      });
    }),
  );

  suite.effect('skips a lexeme whose forms are all too short and keeps the rest of the source', () =>
    Effect.gen(function* skipShort() {
      const lexicon = yield* loadCsLexicon(yield* fullData('do\tnoun\tdo\nstůl\tnoun\tstůl stolu'));
      expect(lexicon.lexemeKeys).toEqual(['stůl:noun:1']);
      expect(lexicon.lookup('do')).toEqual([]);
      expect(lexicon.lookup('stolu')).toEqual([0]);
      expect(lexicon.lookup('stul')).toEqual([0]);
      // Nothing usable at all is still an empty lexicon.
      expect(yield* sourceFailure('do\tnoun\tdo\non\tnoun\ton')).toEqual(new CsLexiconInvalid({ code: 'empty' }));
    }),
  );

  suite.effect('attests the lemma when the source lists only the other forms', () =>
    Effect.gen(function* attestLemma() {
      const lexicon = yield* loadCsLexicon(yield* fullData('stůl\tnoun\tstolu stole stolem'));
      expect(lexicon.lookup('stul')).toEqual([0]);
      expect(lexicon.lookup('stolu')).toEqual([0]);
      // stole, stolem, stolu, stul: 2 × 20 + 8 × 5 + 4 × 4 bytes.
      expect(lexicon.coverage).toEqual({ foldedForms: 4, indexBytes: 96, kind: 'full', lexemes: 1 });
    }),
  );

  suite.effect('refuses an empty lexicon at conversion and at load', () =>
    Effect.gen(function* refuseEmpty() {
      expect(yield* sourceFailure('# a truncated source\n\n')).toEqual(new CsLexiconInvalid({ code: 'empty' }));
      expect(yield* sourceFailure('')).toEqual(new CsLexiconInvalid({ code: 'empty' }));
      const empty: CsLexiconData = { ...CS_LEXICON_DATA_V1, forms: '', lexemes: [], postings: '' };
      expect(yield* loadFailure(empty)).toBe('empty');
      const port = csMorphologyDictionary(yield* loadCsMorphologyLexicons([empty]));
      expect(port.readiness).toEqual({ kind: 'unavailable', reason: 'cs-lexicon-empty' });
    }),
  );

  suite.effect('fails the conversion for data the port contract would reject', () =>
    Effect.gen(function* enforcePortLimits() {
      // 32 lexemes on one folded form is the most the port reports; 33 is a build error.
      const widest = yield* fullData(sharing(32));
      const widestPort = csMorphologyDictionary(yield* loadCsMorphologyLexicons([widest]));
      const shared = analysisOf(
        yield* widestPort.analyze({ actualLanguage: 'cs', normalizedSurface: 'spolecny', surface: 'společný' }),
      );
      expect(shared.kind === 'attested' ? shared.lexemeIds.length : 0).toBe(32);
      expect(yield* sourceFailure(sharing(33))).toEqual(new CsLexiconInvalid({ code: 'homonym-limit' }));
      // A lexeme identity is at most 300 characters: `<293 letters>:noun:1` fits, one more does not.
      const longest = 'a'.repeat(293);
      const longestPort = csMorphologyDictionary(
        yield* loadCsMorphologyLexicons([yield* fullData(`${longest}\tnoun\tstůl stolu`)]),
      );
      expect(
        analysisOf(yield* longestPort.analyze({ actualLanguage: 'cs', normalizedSurface: 'stolu', surface: 'stolu' })),
      ).toEqual(attested(`${longest}:noun:1`));
      expect(yield* sourceFailure(`${longest}a\tnoun\tstůl stolu`)).toEqual(
        new CsLexiconInvalid({ code: 'lexeme-id' }),
      );
    }),
  );

  suite.effect('resolves a lexicon only for its exact identity and keeps a superseded version loadable', () =>
    Effect.gen(function* resolveIdentity() {
      const lexicons = yield* StructuredMorphologyLexicons;
      const current = lexicons.resolve(identityOf(seedIdentity));
      expect(current?.identity).toEqual(seedIdentity);
      expect(current?.lookup('stolu')).toEqual([6]);
      expect(current?.lookup('stolek')).toEqual([]);
      expect(
        lexicons.resolve(identityOf({ ...seedIdentity, dictionaryVersion: '2026-12-04.00000000' })),
      ).toBeUndefined();
      expect(lexicons.resolve(identityOf({ ...seedIdentity, analyzerVersion: '2' }))).toBeUndefined();

      const { data, lexicon: next } = yield* homonymLexicon;
      const set = yield* loadCsMorphologyLexicons([CS_LEXICON_DATA_V1, data]);
      expect(csMorphologyDictionary(set).readiness).toEqual({ identity: next.identity, kind: 'ready' });
      // Only the current version is read up front; resolving it does not read the superseded one.
      expect(resolveCsMorphologyLexicon(set, next.identity)?.lookup('zenu')).toEqual([2, 6]);
      expect(resolveCsMorphologyLexicon(set, identityOf({ ...next.identity, analyzerVersion: '2' }))).toBeUndefined();
      expect(set.initialized()).toEqual([data.dataVersion]);
      expect(resolveCsMorphologyLexicon(set, identityOf(seedIdentity))?.lookup('zidlemi')).toEqual([8]);
      expect(set.initialized()).toEqual([data.dataVersion, SEED_VERSION]);
      // The other way round: serving the seed never reads a version that is not asked for.
      const seedCurrent = yield* loadCsMorphologyLexicons([data, CS_LEXICON_DATA_V1]);
      expect(resolveCsMorphologyLexicon(seedCurrent, identityOf(seedIdentity))?.lookup('stolu')).toEqual([6]);
      expect(seedCurrent.initialized()).toEqual([SEED_VERSION]);
    }),
  );

  suite.effect('reports data that does not load as unavailable instead of matching without morphology', () =>
    Effect.gen(function* reportUnavailable() {
      const set = yield* loadCsMorphologyLexicons([{ ...CS_LEXICON_DATA_V1, dataVersion: '2026-12-04.00000000' }]);
      const port = csMorphologyDictionary(set);
      expect(set.lexiconOf('2026-12-04.00000000')).toBeUndefined();
      expect(port.readiness).toEqual({ kind: 'unavailable', reason: 'cs-lexicon-data-version' });
      const analysis = yield* Effect.flip(
        port.analyze({ actualLanguage: 'cs', normalizedSurface: 'zidle', surface: 'židle' }),
      );
      expect(analysis).toEqual(new LexicalAnalyzerUnavailable({ code: 'missing-dictionary' }));
      const prepared = yield* prepareLexicalQuery(request(['zidlemi']));
      const matching = yield* Effect.flip(
        matchLexicalQuery(prepared, [field('Jídelní židle')]).pipe(Effect.provideService(MorphologyDictionary, port)),
      );
      expect(matching).toEqual(new LexicalAnalyzerUnavailable({ code: 'missing-dictionary' }));
    }),
  );

  suite.effect('puts the analyzer identity and data version into the structured profile fingerprint', () =>
    Effect.gen(function* fingerprintIdentity() {
      const { lexicon: next } = yield* homonymLexicon;
      const seed = yield* loadCsLexicon(CS_LEXICON_DATA_V1);
      const withSeed = coreSearchStructuredProfileFingerprint(profile({ identity: seed.identity, kind: 'morphology' }));
      expect(withSeed).toBe(
        coreSearchStructuredProfileFingerprint(profile({ identity: seedIdentity, kind: 'morphology' })),
      );
      expect(withSeed).not.toBe(
        coreSearchStructuredProfileFingerprint(profile({ identity: next.identity, kind: 'morphology' })),
      );
      expect(withSeed).not.toBe(coreSearchStructuredProfileFingerprint(profile({ kind: 'none' })));
    }),
  );

  suite.effect('builds, loads and serves a synthetic lexicon of several thousand forms as a new data version', () =>
    Effect.gen(function* serveSyntheticLexicon() {
      const expected = syntheticExpectation();
      const data = yield* syntheticData();
      const lexicon = yield* loadCsLexicon(data);
      expect(expected.size).toBeGreaterThan(5000);
      expect(lexicon.coverage).toEqual({
        foldedForms: expected.size,
        indexBytes: indexBytesOf(data),
        kind: 'full',
        lexemes: syntheticRows.length,
      });
      expect(lexicon.coverage.indexBytes).toBeLessThan(CS_LEXICON_LIMITS.maxIndexBytes);
      // Every listed form finds exactly the lexemes that list it, by folded spelling.
      const mismatches = [...expected].filter(
        ([form, keys]) =>
          JSON.stringify(lexicon.lookup(form).map((id) => lexicon.lexemeKeys[id])) !== JSON.stringify(keys),
      );
      expect(mismatches).toEqual([]);
      // "babami" and "bábami" fold alike: the nouns "baba" and "bába" share the form.
      expect(lexicon.lookup(normalizeLexicalText('bábami')).map((id) => lexicon.lexemeKeys[id])).toEqual([
        'baba:noun:1',
        'bába:noun:1',
      ]);
      // A stem, a longer word and a word between two forms are unknown.
      expect(lexicon.lookup('bab')).toEqual([]);
      expect(lexicon.lookup('babamix')).toEqual([]);
      expect(lexicon.lookup('aaa')).toEqual([]);
      expect(lexicon.lookup('zzzz')).toEqual([]);

      // The same rows in another order are the same data version.
      expect((yield* syntheticData(syntheticRows.toReversed())).dataVersion).toBe(data.dataVersion);

      // Appended after the seed, it becomes the current version: a new profile fingerprint, so
      // active generations rebuild, while the seed stays resolvable for the generation in service.
      const set = yield* loadCsMorphologyLexicons([CS_LEXICON_DATA_V1, data]);
      const port = csMorphologyDictionary(set);
      expect(port.readiness).toEqual({ identity: lexicon.identity, kind: 'ready' });
      expect(
        analysisOf(yield* port.analyze({ actualLanguage: 'cs', normalizedSurface: 'bakou', surface: 'bákou' })),
      ).toEqual({
        kind: 'attested',
        lexemeIds: ['baka:noun:1', 'baký:adjective:1', 'báka:noun:1', 'báký:adjective:1'],
      });
      expect(
        coreSearchStructuredProfileFingerprint(profile({ identity: lexicon.identity, kind: 'morphology' })),
      ).not.toBe(coreSearchStructuredProfileFingerprint(profile({ identity: seedIdentity, kind: 'morphology' })));
      expect(resolveCsMorphologyLexicon(set, identityOf(seedIdentity))?.lookup('stolu')).toEqual([6]);
    }),
  );

  suite.effect('finds forms with letters outside the basic plane in the order the build sorts them', () =>
    Effect.gen(function* findSupplementaryForms() {
      // U+10428 is two code units starting below U+FA0E: code unit order, not code point order.
      const deseret = String.fromCodePoint(0x1_04_28);
      const ideograph = String.fromCodePoint(0xfa_0e);
      const lexicon = yield* loadCsLexicon(
        yield* fullData(
          [`a${deseret}bc\tnoun\ta${deseret}bd a${deseret}${deseret}`, `a${ideograph}bc\tnoun\ta${ideograph}bd`].join(
            '\n',
          ),
        ),
      );
      expect(lexicon.lookup(`a${deseret}bd`)).toEqual([0]);
      expect(lexicon.lookup(`a${deseret}${deseret}`)).toEqual([0]);
      expect(lexicon.lookup(normalizeLexicalText(`A${String.fromCodePoint(0x1_04_00)}BC`))).toEqual([0]);
      expect(lexicon.lookup(`a${ideograph}bc`)).toEqual([1]);
      expect(lexicon.lookup(`a${deseret}`)).toEqual([]);
      expect(lexicon.lookup(`a${ideograph}`)).toEqual([]);
    }),
  );

  suite.effect('refuses a lexicon over a size limit before hashing or decoding it', () =>
    Effect.gen(function* refuseOversized() {
      expect(sizeFailure({ lexemes: Array.from({ length: CS_LEXICON_LIMITS.maxLexemes + 1 }, () => 'a:noun:1') })).toBe(
        'lexeme-limit',
      );
      expect(sizeFailure({ forms: `0${'a'.repeat(CS_LEXICON_LIMITS.maxDataCodeUnits)}`, postings: '0' })).toBe(
        'data-size-limit',
      );
      expect(
        sizeFailure({ forms: Array.from({ length: CS_LEXICON_LIMITS.maxFoldedForms + 1 }, () => '0a').join(' ') }),
      ).toBe('form-limit');
      expect(
        sizeFailure({
          forms: '0a',
          postings: Array.from({ length: CS_LEXICON_LIMITS.maxLexemeIds + 1 }, () => '0').join(','),
        }),
      ).toBe('lexeme-id-limit');
      // 1000 forms of 40 000 letters and more are few code units of data but decode to over 64 MiB;
      // 800 of them decode to just under 64 MiB and go on to the digest check, which they fail.
      expect(sizeFailure(growingForms(1000, 40_000))).toBe('index-size-limit');
      expect(sizeFailure(growingForms(800, 40_000))).toBe('data-version');
      const port = csMorphologyDictionary(
        yield* loadCsMorphologyLexicons([{ ...CS_LEXICON_DATA_V1, ...growingForms(1000, 40_000) }]),
      );
      expect(port.readiness).toEqual({ kind: 'unavailable', reason: 'cs-lexicon-index-size-limit' });
    }),
  );
});

const isBuildFailure = Schema.is(CsMorphologyBuildFailed);
const runBuild = Command.runWith(buildCsMorphologyCommand, { renderErrors: false, version: '1.0.0' });
const buildFailure = (argv: readonly string[]) =>
  runBuild(argv).pipe(
    Effect.flip,
    Effect.map((failure) => (isBuildFailure(failure) ? failure.reason : 'not a build failure')),
  );

it.layer(NodeServices.layer, { excludeTestServices: true })('Czech morphology build script', (suite) => {
  suite.effect('refuses full coverage unless a source lexicon contributes lexemes, before writing output', () =>
    Effect.gen(function* refuseSeedAsFull() {
      const fileSystem = yield* FileSystem.FileSystem;
      const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: 'cs-morphology-' });
      const out = `${directory}/cs-data.ts`;
      const supplement = `${directory}/supplement.tsv`;
      const source = `${directory}/lexicon.tsv`;
      const short = `${directory}/short.tsv`;
      const overlapping = `${directory}/overlapping.tsv`;
      const broken = `${directory}/broken.tsv`;
      yield* fileSystem.writeFileString(supplement, 'pes\tnoun\tpes psa psovi\n');
      yield* fileSystem.writeFileString(source, 'kočka\tnoun\tkočka kočky kočce\n');
      yield* fileSystem.writeFileString(short, 'do\tnoun\tdo\n');
      yield* fileSystem.writeFileString(broken, 'kočka\tnoun\tkočka\nkočka\tnoun\tkoč-ky\n');
      yield* fileSystem.writeFileString(overlapping, 'kočka\tnoun\tkočka\nžidle\tnoun\tžidle\n');
      const base = ['--source-date', '2026-01-01', '--out', out];
      const needsSource =
        'coverage full needs a --source lexicon that contributes lexemes; the seed alone is coverage seed';

      expect(yield* buildFailure([...base, '--coverage', 'full'])).toBe(needsSource);
      // A supplement extends the seed; it is not a general lexicon.
      expect(yield* buildFailure([...base, '--coverage', 'full', '--supplement', supplement])).toBe(needsSource);
      // A source that contributes no lexeme does not make the seed general either.
      expect(yield* buildFailure([...base, '--coverage', 'full', '--source', short])).toBe(needsSource);
      expect(yield* fileSystem.exists(out)).toBe(false);

      // A defective row is reported with the file it is in, not only its line.
      expect(yield* buildFailure([...base, '--coverage', 'full', '--source', broken])).toBe(
        `invalid lexicon source: form at line 2 of ${broken}`,
      );
      expect(yield* fileSystem.exists(out)).toBe(false);

      expect(yield* buildFailure([...base, '--coverage', 'full', '--source', overlapping])).toBe(
        `invalid lexicon source: overlap at line 2 of ${overlapping}`,
      );
      expect(yield* fileSystem.exists(out)).toBe(false);

      yield* runBuild([...base, '--coverage', 'full', '--source', source]);
      const full = yield* fileSystem.readFileString(out);
      expect(full).toContain("coverage: 'full'");
      expect(full).toContain("'kočka:noun:1'");
      expect(full).toContain("'židle:noun:1'");

      yield* runBuild([...base, '--coverage', 'seed']);
      expect(yield* fileSystem.readFileString(out)).toContain("coverage: 'seed'");
    }),
  );

  suite.effect('turns a dropped-in lexicon file into the data module of a new slot', () =>
    Effect.gen(function* buildDataDrop() {
      const fileSystem = yield* FileSystem.FileSystem;
      const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: 'cs-morphology-' });
      const source = `${directory}/lexicon.tsv`;
      const out = `${directory}/cs-data-v2.ts`;
      yield* fileSystem.writeFileString(
        source,
        `# synthetic, not a real dictionary\n${syntheticSource(syntheticRows)}\n`,
      );
      yield* runBuild([
        '--source',
        source,
        '--source-date',
        '2026-12-18',
        '--coverage',
        'full',
        '--without-seed',
        '--slot',
        '2',
        '--out',
        out,
      ]);
      expect(yield* fileSystem.readFileString(out)).toBe(renderCsLexiconDataModule(yield* syntheticData(), '2'));
    }),
  );

  suite.effect('packs a dropped-in lexicon into generated pack modules', () =>
    Effect.gen(function* buildPackedDataDrop() {
      const fileSystem = yield* FileSystem.FileSystem;
      const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: 'cs-morphology-' });
      const source = `${directory}/lexicon.tsv`;
      const notice = `${directory}/notice.txt`;
      const out = `${directory}/cs-data-v2.ts`;
      yield* fileSystem.writeFileString(
        source,
        `# synthetic, not a real dictionary\n${syntheticSource(syntheticRows)}\n`,
      );
      yield* fileSystem.writeFileString(notice, 'Line one\n\nLine three\n');
      yield* fileSystem.writeFileString(`${directory}/cs-data-v2-part-7.ts`, 'stale');
      yield* runBuild([
        '--source',
        source,
        '--source-date',
        '2026-12-18',
        '--coverage',
        'full',
        '--without-seed',
        '--slot',
        '2',
        '--packed',
        '--out',
        out,
        '--notice',
        notice,
      ]);
      const data = yield* syntheticData();
      const { metadata, pack } = packCsLexicon(data, (yield* loadCsLexicon(data)).coverage, [
        'Line one',
        '',
        'Line three',
      ]);
      const expected = renderCsLexiconPackModules(
        { metadata, pack },
        { partLength: CS_LEXICON_PAYLOAD_PART_LENGTH, slot: '2', stem: 'cs-data-v2' },
      );
      expect(expected.map((module) => module.file)).toEqual([
        'cs-data-v2-part-1.ts',
        'cs-data-v2.ts',
        'cs-data-v2-meta.ts',
      ]);
      for (const module of expected) {
        expect(yield* fileSystem.readFileString(`${directory}/${module.file}`)).toBe(module.text);
      }
      expect(yield* fileSystem.exists(`${directory}/cs-data-v2-part-7.ts`)).toBe(false);
      const read = yield* unpackCsLexicon(pack, metadata);
      expect(read.kind).toBe('loaded');
      if (read.kind === 'loaded') {
        expect(read.lexicon.identity.dictionaryVersion).toBe(data.dataVersion);
      }
    }),
  );

  suite.effect('splits the payload across part modules that join back losslessly', () =>
    Effect.gen(function* splitPayload() {
      const data = yield* syntheticData();
      const packed = packCsLexicon(data, (yield* loadCsLexicon(data)).coverage, []);
      const modules = renderCsLexiconPackModules(packed, {
        partLength: 64,
        slot: '9',
        stem: 'cs-data-v9',
      });
      const parts = modules.filter((module) => /^cs-data-v9-part-\d+\.ts$/u.test(module.file));
      expect(parts.length).toBe(Math.ceil(packed.pack.payload.length / 64));
      const shared = modules.find((module) => module.file === 'cs-data-v9.ts');
      expect(shared).toBeDefined();
      const joined = parts
        .map((module) => [...module.text.matchAll(/'(?<payload>[A-Za-z0-9+/=]*)'/gu)].at(-1)?.groups?.['payload'] ?? '')
        .join('');
      expect(joined).toBe(packed.pack.payload);
      for (let part = 1; part <= parts.length; part += 1) {
        expect(shared?.text).toContain(
          `import { CS_LEXICON_PACK_V9_PART_${part} } from './cs-data-v9-part-${part}.ts';`,
        );
      }
    }),
  );

  suite.effect('refuses an output that is not a .ts module', () =>
    Effect.gen(function* refuseJsonOutput() {
      const fileSystem = yield* FileSystem.FileSystem;
      const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: 'cs-morphology-' });
      expect(
        yield* buildFailure([
          '--source-date',
          '2026-01-01',
          '--coverage',
          'seed',
          '--packed',
          '--out',
          `${directory}/invalid-output.json`,
        ]),
      ).toBe('out must name a .ts module');
    }),
  );

  suite.effect('writes a licence notice as a comment under the module first line', () =>
    Effect.gen(function* buildWithNotice() {
      const fileSystem = yield* FileSystem.FileSystem;
      const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: 'cs-morphology-' });
      const notice = `${directory}/notice.txt`;
      const out = `${directory}/cs-data.ts`;
      const noticeText = 'Line one\n\nLine three\n';
      yield* fileSystem.writeFileString(notice, noticeText);
      yield* runBuild(['--source-date', '2026-12-04', '--coverage', 'seed', '--notice', notice, '--out', out]);
      const moduleText = yield* fileSystem.readFileString(out);
      expect(moduleText).toBe(renderCsLexiconDataModule(CS_LEXICON_DATA_V1, '1', noticeText));
      const lines = moduleText.split('\n');
      expect(lines.slice(1, 6)).toEqual(['/*', ' * Line one', ' *', ' * Line three', ' */']);
    }),
  );

  suite.effect('refuses a notice containing */ before writing output', () =>
    Effect.gen(function* refuseBadNotice() {
      const fileSystem = yield* FileSystem.FileSystem;
      const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: 'cs-morphology-' });
      const notice = `${directory}/notice.txt`;
      const out = `${directory}/cs-data.ts`;
      yield* fileSystem.writeFileString(notice, 'a */ b');
      expect(
        yield* buildFailure(['--source-date', '2026-12-04', '--coverage', 'seed', '--notice', notice, '--out', out]),
      ).toBe('notice must not contain */');
      expect(yield* fileSystem.exists(out)).toBe(false);
    }),
  );
});
