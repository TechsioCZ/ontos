import { fileURLToPath } from 'node:url';

import { NodeServices } from '@effect/platform-node';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { Effect, FileSystem, Order, Schema } from 'effect';
import { Command } from 'effect/cli';
import { describe, expect, it } from 'effect-rstest';

import { CS_SEED_SOURCE, buildCsMorphologyCommand } from '../../scripts/build-cs-morphology.mts';
import {
  CsLexiconSourceInvalid,
  convertCsLexiconSourcesCommand,
  convertMajka,
  mergeCsSources,
  readMajkaEntries,
  renderCsSourceTsv,
  wiktionaryPageRows,
} from '../../scripts/convert-cs-lexicon-sources.mts';
import { buildCsLexiconData, loadCsLexicon } from '../../src/search/lexical/morphology/cs-lexicon.ts';
import { normalizeLexicalText } from '../../src/search/lexical/text.ts';
import {
  csLexiconFixtureData,
  encodeMajkaAutomaton,
  MAJKA_FIXTURE_COMPOUNDS,
  MAJKA_FIXTURE_ENTRIES,
} from '../support/cs-lexicon-fixture.ts';

interface MajkaEntry {
  readonly form: string;
  readonly lemma: string;
  readonly tag: string;
}

const entryOrder = Order.combine(
  Order.mapInput(Order.String, ({ form }: MajkaEntry) => form),
  Order.mapInput(Order.String, ({ tag }: MajkaEntry) => tag),
);

const sortedEntries = (entries: readonly MajkaEntry[]): readonly MajkaEntry[] => entries.toSorted(entryOrder);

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

  it.effect('reads every type 1 Majka entry after the word-start arc', () =>
    Effect.gen(function* readTypeOneEntries() {
      const entries = yield* readMajkaEntries(encodeMajkaAutomaton(MAJKA_FIXTURE_ENTRIES, 1));
      expect(sortedEntries(entries)).toEqual(
        sortedEntries([
          { form: 'Praha', lemma: 'Praha', tag: 'k1gFnSc1' },
          { form: 'lampa', lemma: 'lampa', tag: 'k1gFnSc1' },
          { form: 'lampami', lemma: 'lampa', tag: 'k1gFnPc7' },
          { form: 'lampou', lemma: 'lampa', tag: 'k1gFnSc' },
          { form: 'lampy', lemma: 'lampa', tag: 'k1gFnSc2' },
          { form: 'nestolní', lemma: 'stolní', tag: 'k2eNgFnSc1d1' },
          { form: 'nesvítí', lemma: 'svítit', tag: 'k5eNaImIp3nS' },
          { form: 'rychle', lemma: 'rychle', tag: 'k6eAd1' },
          { form: 'stolní', lemma: 'stolní', tag: 'k2eAgFnSc1d1' },
          { form: 'stolních', lemma: 'stolní', tag: 'k2eAgFnPc2d1' },
          { form: 'svítit', lemma: 'svítit', tag: 'k5eAaImF' },
          { form: 'svítí', lemma: 'svítit', tag: 'k5eAaImIp3nS' },
          { form: 'židlemi', lemma: 'židle', tag: 'k1gFnPc7' },
        ]),
      );
      expect(entries.filter(({ form }) => form.startsWith('^'))).toEqual([]);
    }),
  );

  it.effect('reads type 129 Majka entries whose form marks the head and the cut', () =>
    Effect.gen(function* readTypeOneTwoNineEntries() {
      const entries = yield* readMajkaEntries(
        encodeMajkaAutomaton(['nestolní:CA:k2eNgFnSc1d1', 'stolní:AA:k2eAgFnSc1d1'], 129),
      );
      expect(sortedEntries(entries)).toEqual(
        sortedEntries([
          { form: 'nestolní', lemma: 'stolní', tag: 'k2eNgFnSc1d1' },
          { form: 'stolní', lemma: 'stolní', tag: 'k2eAgFnSc1d1' },
        ]),
      );
    }),
  );

  it.effect('skips generated Majka compound words that continue into the shared second-part automaton', () =>
    Effect.gen(function* skipCompoundWords() {
      const plain = yield* readMajkaEntries(encodeMajkaAutomaton(MAJKA_FIXTURE_ENTRIES, 1));
      const compound = yield* readMajkaEntries(encodeMajkaAutomaton(MAJKA_FIXTURE_ENTRIES, 1, MAJKA_FIXTURE_COMPOUNDS));
      expect(sortedEntries(compound)).toEqual(sortedEntries(plain));
      expect(compound.filter(({ form }) => form.startsWith('černo'))).toEqual([]);
    }),
  );

  it.effect('rejects a Majka automaton whose compound arcs point to different second-part automata', () =>
    Effect.gen(function* rejectSplitCompoundAutomata() {
      const bytes = encodeMajkaAutomaton([...MAJKA_FIXTURE_ENTRIES, 'sci-fi:A:k1gNnSc1'], 1, MAJKA_FIXTURE_COMPOUNDS);
      expect((yield* Effect.flip(readMajkaEntries(bytes))).reason).toBe('majka-layout');
    }),
  );

  it.effect('converts the Majka compound automaton to the same rows as the plain automaton', () =>
    Effect.gen(function* convertCompoundFixture() {
      const plain = yield* convertMajka(encodeMajkaAutomaton(MAJKA_FIXTURE_ENTRIES, 1));
      const compound = yield* convertMajka(encodeMajkaAutomaton(MAJKA_FIXTURE_ENTRIES, 1, MAJKA_FIXTURE_COMPOUNDS));
      expect(compound).toEqual(plain);
    }),
  );

  it.effect('rejects a Majka automaton with a bad header, type or arc layout', () =>
    Effect.gen(function* rejectInvalidAutomata() {
      const badMagic = encodeMajkaAutomaton(MAJKA_FIXTURE_ENTRIES, 1);
      badMagic[0] = 0;
      expect((yield* Effect.flip(readMajkaEntries(badMagic))).reason).toBe('majka-header');

      const badGtl = encodeMajkaAutomaton(MAJKA_FIXTURE_ENTRIES, 1);
      badGtl[7] = 0x13;
      expect((yield* Effect.flip(readMajkaEntries(badGtl))).reason).toBe('majka-header');

      const badType = encodeMajkaAutomaton(MAJKA_FIXTURE_ENTRIES, 1);
      badType[8] = 7;
      expect((yield* Effect.flip(readMajkaEntries(badType))).reason).toBe('majka-type');

      const badRootArc = encodeMajkaAutomaton(MAJKA_FIXTURE_ENTRIES, 1);
      badRootArc[24] = 0x21;
      expect((yield* Effect.flip(readMajkaEntries(badRootArc))).reason).toBe('majka-layout');

      const nextWithoutLast = Uint8Array.from([
        ...encodeMajkaAutomaton(MAJKA_FIXTURE_ENTRIES, 1).subarray(0, 20),
        0,
        0,
        0,
        0,
        0x61,
        0x04,
      ]);
      expect((yield* Effect.flip(readMajkaEntries(nextWithoutLast))).reason).toBe('majka-layout');
    }),
  );

  it.effect('turns Majka fixture tags into sorted noun, adjective and verb rows with skip counts', () =>
    Effect.gen(function* convertFixture() {
      const converted = yield* convertMajka(encodeMajkaAutomaton(MAJKA_FIXTURE_ENTRIES, 1));
      expect(converted).toEqual({
        entries: 13,
        rows: [
          { forms: ['lampa', 'lampami', 'lampy'], lemma: 'lampa', negated: [], pos: 'noun' },
          { forms: ['stolní', 'stolních'], lemma: 'stolní', negated: ['nestolní'], pos: 'adjective' },
          { forms: ['svítit', 'svítí'], lemma: 'svítit', negated: ['nesvítí'], pos: 'verb' },
          { forms: ['židlemi'], lemma: 'židle', negated: [], pos: 'noun' },
        ],
        skipped: { name: 1, 'negated-conflict': 0, 'no-forms': 0, pos: 1, tag: 1 },
      });
    }),
  );

  it.effect('keeps the negated form of a type 129 entry next to its plain form', () =>
    Effect.gen(function* convertTypeOneTwoNine() {
      const converted = yield* convertMajka(
        encodeMajkaAutomaton(['nestolní:CA:k2eNgFnSc1d1', 'stolní:AA:k2eAgFnSc1d1'], 129),
      );
      expect(converted.rows).toEqual([{ forms: ['stolní'], lemma: 'stolní', negated: ['nestolní'], pos: 'adjective' }]);
    }),
  );

  it.effect('drops a negated form that folds to a plain form of the same group', () =>
    Effect.gen(function* dropNegatedConflict() {
      const converted = yield* convertMajka(encodeMajkaAutomaton(['dobrý:A:k2eAgMnSc1d1', 'dobrý:A:k2eNgMnSc1d1'], 1));
      expect(converted.rows).toEqual([{ forms: ['dobrý'], lemma: 'dobrý', negated: [], pos: 'adjective' }]);
      expect(converted.skipped['negated-conflict']).toBe(1);
    }),
  );

  it.effect('drops a group that has no plain form', () =>
    Effect.gen(function* dropFormlessGroup() {
      const converted = yield* convertMajka(encodeMajkaAutomaton(['nedobrý:Hdobrý:k2eNgMnSc1d1'], 1));
      expect(converted.rows).toEqual([]);
      expect(converted.skipped['no-forms']).toBe(1);
    }),
  );

  it('reads Czech noun forms, ignoring refs, inner templates, links and the Slovak section', () => {
    expect(
      wiktionaryPageRows(
        'pohovka',
        [
          '== čeština ==',
          '=== podstatné jméno ===',
          '{{Substantivum (cs)',
          '| snom = pohovka',
          '| sgen = pohovky',
          '| sdat = pohovce<ref>x</ref>',
          '| sins = pohovkou',
          '| pnom = {{Příznak2|zast.}} pohovky',
          '| pgen = pohovek',
          '| pdat = pohovkám',
          '| pins = pohovkami',
          '}}',
          '== slovenčina ==',
          '{{Substantivum (sk)',
          '| snom = pohovka',
          '| pnom = gauče',
          '}}',
        ].join('\n'),
      ),
    ).toEqual([
      {
        forms: ['pohovce', 'pohovek', 'pohovka', 'pohovkami', 'pohovkou', 'pohovky', 'pohovkám'],
        lemma: 'pohovka',
        negated: [],
        pos: 'noun',
      },
    ]);
  });

  it('reads Czech adjective forms, resolving linked and piped link values', () => {
    expect(
      wiktionaryPageRows(
        'zelený',
        [
          '== čeština ==',
          '=== přídavné jméno ===',
          '{{Adjektivum (cs)',
          '| snom-m = [[zelený]]',
          '| snom-f = [[zelená]]',
          '| snom-n = [[zelené|zelené]]',
          '| sgen-m = zeleného',
          '}}',
        ].join('\n'),
      ),
    ).toEqual([{ forms: ['zelená', 'zelené', 'zeleného', 'zelený'], lemma: 'zelený', negated: [], pos: 'adjective' }]);
  });

  it('reads a plain Czech noun page with two forms and more', () => {
    expect(
      wiktionaryPageRows(
        'lampa',
        ['== čeština ==', '{{Substantivum (cs)', '| snom = lampa', '| pnom = lampy', '| pdat = lampám', '}}'].join(
          '\n',
        ),
      ),
    ).toEqual([{ forms: ['lampa', 'lampy', 'lampám'], lemma: 'lampa', negated: [], pos: 'noun' }]);
  });

  it('ignores a Czech section with no noun or adjective template', () => {
    expect(
      wiktionaryPageRows('hrát', ['== čeština ==', '{{Sloveso (cs)', '| inf = hrát', '| 1s = hraji', '}}'].join('\n')),
    ).toEqual([]);
  });

  it('ignores a noun table outside the Czech section', () => {
    expect(
      wiktionaryPageRows(
        'kočka',
        ['== slovenčina ==', '{{Substantivum (cs)', '| snom = kočka', '| pnom = kočky', '}}'].join('\n'),
      ),
    ).toEqual([]);
  });

  it('drops pages whose title is not a lowercase word', () => {
    expect(
      wiktionaryPageRows(
        'Praha',
        ['== čeština ==', '{{Substantivum (cs)', '| snom = Praha', '| sgen = Prahy', '}}'].join('\n'),
      ),
    ).toEqual([]);
  });

  it('skips a table with fewer than two distinct forms', () => {
    expect(
      wiktionaryPageRows('mlha', ['== čeština ==', '{{Substantivum (cs)', '| snom = mlha', '}}'].join('\n')),
    ).toEqual([]);
  });

  it('merges two tables of the same part of speech on one page into a single row', () => {
    expect(
      wiktionaryPageRows(
        'deska',
        [
          '== čeština ==',
          '{{Substantivum (cs)',
          '| snom = deska',
          '| sgen = desky',
          '}}',
          '{{Substantivum (cs)',
          '| snom = deska',
          '| pnom = desky',
          '| pgen = desek',
          '}}',
        ].join('\n'),
      ),
    ).toEqual([{ forms: ['desek', 'deska', 'desky'], lemma: 'deska', negated: [], pos: 'noun' }]);
  });
});

const runConvert = Command.runWith(convertCsLexiconSourcesCommand, { renderErrors: false, version: '1.0.0' });
const runBuildMorphology = Command.runWith(buildCsMorphologyCommand, { renderErrors: false, version: '1.0.0' });

it.layer(NodeServices.layer, { excludeTestServices: true })('Czech lexicon source converter command', (suite) => {
  suite.effect('finds inflected forms through the fixture-built data and keeps unknown and negated forms out', () =>
    Effect.gen(function* lookupFixtureData() {
      const data = yield* csLexiconFixtureData;
      expect(data.coverage).toBe('full');
      const lexicon = yield* loadCsLexicon(data);
      const keys = (surface: string) =>
        lexicon.lookup(normalizeLexicalText(surface)).map((id) => lexicon.lexemeKeys[id]);
      expect(keys('lampami')).toEqual(['lampa:noun:1']);
      expect(keys('pohovky')).toEqual(['pohovka:noun:1']);
      expect(keys('svítí')).toEqual(['svítit:verb:1']);
      expect(keys('zidlemi')).toEqual(['židle:noun:1']);
      expect(keys('nestolní')).toEqual([]);
      expect(keys('zelenému')).toEqual([]);
    }),
  );

  suite.effect('writes the committed source, supplement and licence notice from the fixtures', () =>
    Effect.gen(function* convertSources() {
      const fileSystem = yield* FileSystem.FileSystem;
      const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: 'cs-lexicon-' });
      const majkaPath = `${directory}/majka-fixture.w-lt`;
      const sourceOut = `${directory}/source.tsv`;
      const supplementOut = `${directory}/supplement.tsv`;
      const noticeOut = `${directory}/NOTICE`;
      const wiktionaryPath = fileURLToPath(new URL('../fixtures/cs-lexicon/wiktionary.xml', import.meta.url));
      const majkaBytes = encodeMajkaAutomaton(MAJKA_FIXTURE_ENTRIES, 1);
      const xmlBytes = yield* fileSystem.readFile(wiktionaryPath);
      yield* fileSystem.writeFile(majkaPath, majkaBytes);
      yield* runConvert([
        '--downloaded',
        '2026-12-19',
        '--majka',
        majkaPath,
        '--wiktionary',
        wiktionaryPath,
        '--source-out',
        sourceOut,
        '--supplement-out',
        supplementOut,
        '--notice-out',
        noticeOut,
      ]);
      const expectedSource = yield* fileSystem.readFileString(
        fileURLToPath(new URL('../fixtures/cs-lexicon/source.tsv', import.meta.url)),
      );
      const expectedSupplement = yield* fileSystem.readFileString(
        fileURLToPath(new URL('../fixtures/cs-lexicon/supplement.tsv', import.meta.url)),
      );
      expect(yield* fileSystem.readFileString(sourceOut)).toBe(expectedSource);
      expect(yield* fileSystem.readFileString(supplementOut)).toBe(expectedSupplement);
      const notice = yield* fileSystem.readFileString(noticeOut);
      expect(notice).toContain(bytesToHex(sha256(majkaBytes)));
      expect(notice).toContain(bytesToHex(sha256(xmlBytes)));
      expect(notice).toContain('CC BY-SA 4.0');
    }),
  );

  suite.effect('builds a full lexicon module from the committed fixture TSVs', () =>
    Effect.gen(function* buildFullModule() {
      const fileSystem = yield* FileSystem.FileSystem;
      const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: 'cs-lexicon-build-' });
      const out = `${directory}/cs-data-v2.ts`;
      yield* runBuildMorphology([
        '--source',
        fileURLToPath(new URL('../fixtures/cs-lexicon/source.tsv', import.meta.url)),
        '--supplement',
        fileURLToPath(new URL('../fixtures/cs-lexicon/supplement.tsv', import.meta.url)),
        '--source-date',
        '2026-12-19',
        '--coverage',
        'full',
        '--slot',
        '2',
        '--out',
        out,
      ]);
      const module = yield* fileSystem.readFileString(out);
      expect(module).toContain("coverage: 'full'");
      expect(module).toContain("'pohovka:noun:1'");
      expect(module).toContain("'lampa:noun:1'");
    }),
  );

  suite.effect('rejects a download date that is not in YYYY-MM-DD form', () =>
    Effect.gen(function* rejectDownloadDate() {
      const failure = yield* Effect.flip(
        runConvert([
          '--downloaded',
          '19.12.2026',
          '--majka',
          '/nonexistent/majka.w-lt',
          '--wiktionary',
          '/nonexistent/wiktionary.xml',
          '--source-out',
          '/nonexistent/source.tsv',
          '--supplement-out',
          '/nonexistent/supplement.tsv',
          '--notice-out',
          '/nonexistent/NOTICE',
        ]),
      );
      expect(Schema.is(CsLexiconSourceInvalid)(failure)).toBe(true);
      expect(failure).toMatchObject({ reason: 'downloaded-date' });
    }),
  );
});
