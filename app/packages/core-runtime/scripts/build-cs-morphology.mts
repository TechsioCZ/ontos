#!/usr/bin/env node
import { Buffer } from 'node:buffer';
import { pathToFileURL } from 'node:url';
import { brotliCompressSync, constants } from 'node:zlib';

import { NodeRuntime, NodeServices } from '@effect/platform-node';
import { sha256 } from '@noble/hashes/sha2.js';
import { utf8ToBytes } from '@noble/hashes/utils.js';
import { Console, Effect, FileSystem, Layer, Option, Path, Result, Schema } from 'effect';
import { Command, Flag } from 'effect/cli';
import { Hex } from 'effect/encoding';

import {
  CsLexiconCoverageKindSchema,
  CsLexiconDataSchema,
  buildCsLexiconData,
  readCsLexicon,
} from '../src/search/lexical/morphology/cs-lexicon.ts';
import type { CsLexiconCoverage, CsLexiconData } from '../src/search/lexical/morphology/cs-lexicon.ts';
import type { CsLexiconMetadata, CsLexiconPack } from '../src/search/lexical/morphology/cs-lexicon-pack.ts';

/**
 * Converts lexicon source text into a Czech morphology data file or data module.
 *
 *   node scripts/build-cs-morphology.mts --source-date <YYYY-MM-DD> --coverage <seed|full> \
 *     --out <file>.json [--slot <n>] [--notice <notice.txt>] \
 *     [--source <lexicon.tsv>] [--supplement <supplement.tsv>] [--without-seed]
 *
 * `--out <file>.json` writes the packed data file plus `<file>-meta.ts`; `--out <file>.ts` writes
 * a data module (used for the seed V1).
 *
 * Source format: tab-separated, one lexeme per line: lemma, part of speech (adjective, noun,
 * verb), inflected forms separated by spaces or commas, and optionally a fourth column with the
 * negated forms, which are checked and left out. The reviewed seed below is always part of the
 * build unless `--without-seed` is given. A lemma and part of speech pair may occur in only one
 * source. Without `--source` the script regenerates the seed data module, which is coverage `seed`
 * only: `--coverage full` needs a `--source` that contributes lexemes of its own. The script downloads
 * nothing. With `--notice`, the notice text is written as a comment directly under the first line of
 * the module (a licence notice for third-party data). A source other than text authored in this
 * repository needs the sign-off described in src/search/lexical/morphology/THIRD_PARTY.md before its
 * output is committed.
 */

/**
 * The reviewed seed lexicon, authored in this repository for TechsioCZ/ontos #1599: the mandatory
 * fixtures of #1639 and #1706 with their full paradigms. No third-party data.
 */
export const CS_SEED_SOURCE_DATE = '2026-12-04';
export const CS_SEED_SOURCE = [
  '# lemma, part of speech, forms',
  'židle\tnoun\tžidle židli židlí židlím židlích židlemi',
  'stěna\tnoun\tstěna stěny stěně stěnu stěno stěnou stěn stěnám stěnách stěnami',
  'stůl\tnoun\tstůl stolu stole stolem stoly stolů stolům stolech',
  'polštář\tnoun\tpolštář polštáře polštáři polštářem polštářů polštářům polštářích',
  'držák\tnoun\tdržák držáku držákem držáky držáků držákům držácích',
  'televizor\tnoun\ttelevizor televizoru televizore televizorem televizory televizorů televizorům televizorech',
  'dřevo\tnoun\tdřevo dřeva dřevu dřevě dřevem dřev dřevům dřevech dřevy',
  'dětský\tadjective\tdětský dětského dětskému dětským dětském dětská dětské dětskou dětští dětských dětskými dětskýma',
  'dřevěný\tadjective\tdřevěný dřevěného dřevěnému dřevěným dřevěném dřevěná dřevěné dřevěnou dřevění dřevěných dřevěnými dřevěnýma',
].join('\n');

interface PackedCsLexicon {
  readonly metadata: CsLexiconMetadata;
  readonly pack: CsLexiconPack;
}

const encodeCsLexiconData = Schema.encodeResult(Schema.fromJsonString(CsLexiconDataSchema));

export const packCsLexicon = (
  data: CsLexiconData,
  coverage: CsLexiconCoverage,
  notice: readonly string[],
): PackedCsLexicon => {
  const text = Result.getOrThrow(encodeCsLexiconData(data));
  const bytes = utf8ToBytes(text);
  const payload = Buffer.from(
    brotliCompressSync(bytes, {
      params: {
        [constants.BROTLI_PARAM_QUALITY]: 11,
        [constants.BROTLI_PARAM_SIZE_HINT]: bytes.byteLength,
      },
    }),
  ).toString('base64');
  const pack: CsLexiconPack = {
    codec: 'brotli-base64',
    dataVersion: data.dataVersion,
    notice,
    payload,
  };
  const metadata: CsLexiconMetadata = {
    contentSha256: Hex.encode(sha256(bytes)),
    coverage: data.coverage,
    dataVersion: data.dataVersion,
    foldedForms: coverage.foldedForms,
    formatVersion: data.formatVersion,
    lexemes: coverage.lexemes,
  };
  return { metadata, pack };
};

export class CsMorphologyBuildFailed extends Schema.TaggedError<CsMorphologyBuildFailed>()('CsMorphologyBuildFailed', {
  cause: Schema.optionalKey(Schema.Unknown),
  reason: Schema.String,
}) {}

const isCoverage = Schema.is(CsLexiconCoverageKindSchema);
const SEED_LABEL = 'the built-in seed';
const FULL_NEEDS_SOURCE =
  'coverage full needs a --source lexicon that contributes lexemes; the seed alone is coverage seed';

export const renderCsLexiconDataModule = (data: CsLexiconData, slot: string, notice?: string): string =>
  [
    '/* Generated by scripts/build-cs-morphology.mts. Never edit by hand: regenerate it (see THIRD_PARTY.md). */',
    ...(notice === undefined
      ? []
      : [
          '/*',
          ...notice
            .trimEnd()
            .split('\n')
            .map((line) => (line === '' ? ' *' : ` * ${line}`)),
          ' */',
        ]),
    "import type { CsLexiconData } from './cs-lexicon.ts';",
    '',
    `export const CS_LEXICON_DATA_V${slot}: CsLexiconData = {`,
    `  coverage: '${data.coverage}',`,
    `  dataVersion: '${data.dataVersion}',`,
    `  formatVersion: ${data.formatVersion},`,
    `  forms: '${data.forms}',`,
    '  lexemes: [',
    ...data.lexemes.map((key) => `    '${key}',`),
    '  ],',
    `  postings: '${data.postings}',`,
    '};',
    '',
  ].join('\n');

const encodeJsonString = Schema.encodeResult(Schema.fromJsonString(Schema.String));
const quoteJson = (value: string): string => Result.getOrThrow(encodeJsonString(value));

export const renderCsLexiconPack = (pack: CsLexiconPack): string =>
  [
    '{',
    `  "codec": ${quoteJson(pack.codec)},`,
    `  "dataVersion": ${quoteJson(pack.dataVersion)},`,
    ...(pack.notice.length === 0
      ? ['  "notice": [],']
      : [
          '  "notice": [',
          ...pack.notice.map((line, index) => `    ${quoteJson(line)}${index + 1 === pack.notice.length ? '' : ','}`),
          '  ],',
        ]),
    `  "payload": ${quoteJson(pack.payload)}`,
    '}',
    '',
  ].join('\n');

const formatLexiconCount = (value: number): string => {
  const digits = String(value);
  if (digits.length < 5) {
    return digits;
  }
  const groups: string[] = [];
  for (let end = digits.length; end > 0; end -= 3) {
    groups.unshift(digits.slice(Math.max(0, end - 3), end));
  }
  return groups.join('_');
};

export const renderCsLexiconMetadataModule = (metadata: CsLexiconMetadata, slot: string, dataFile: string): string =>
  [
    '/* Generated by scripts/build-cs-morphology.mts. Never edit by hand: regenerate it (see THIRD_PARTY.md). */',
    "import type { CsLexiconMetadata } from './cs-lexicon-pack.ts';",
    '',
    `/** Identity of the packed data file \`${dataFile}\`; its forms and licence notice are in that file. */`,
    `export const CS_LEXICON_META_V${slot}: CsLexiconMetadata = {`,
    `  contentSha256: '${metadata.contentSha256}',`,
    `  coverage: '${metadata.coverage}',`,
    `  dataVersion: '${metadata.dataVersion}',`,
    `  foldedForms: ${formatLexiconCount(metadata.foldedForms)},`,
    `  formatVersion: ${metadata.formatVersion},`,
    `  lexemes: ${formatLexiconCount(metadata.lexemes)},`,
    '};',
    '',
  ].join('\n');

export const buildCsMorphology = Effect.fn('CoreSearch.morphology.buildCsMorphology')(
  function* buildCsMorphology(input: {
    readonly coverage: string;
    readonly notice: Option.Option<string>;
    readonly out: string;
    readonly slot: string;
    readonly source: Option.Option<string>;
    readonly sourceDate: string;
    readonly supplement: Option.Option<string>;
    readonly withoutSeed: boolean;
  }) {
    const fileSystem = yield* FileSystem.FileSystem;
    const nodePath = yield* Path.Path;
    const coverage = yield* isCoverage(input.coverage)
      ? Effect.succeed(input.coverage)
      : Effect.fail(new CsMorphologyBuildFailed({ reason: 'coverage must be seed or full' }));
    const slot = yield* /^[1-9]\d*$/u.test(input.slot)
      ? Effect.succeed(input.slot)
      : Effect.fail(new CsMorphologyBuildFailed({ reason: 'slot must be a positive integer' }));
    const paths = [...Option.toArray(input.source), ...Option.toArray(input.supplement)];
    const files = yield* Effect.forEach(
      paths,
      (path) =>
        fileSystem
          .readFileString(path, 'utf-8')
          .pipe(Effect.mapError((cause) => new CsMorphologyBuildFailed({ cause, reason: `cannot read ${path}` }))),
      { concurrency: 1 },
    );
    const notice = yield* Option.match(input.notice, {
      onNone: () => Effect.succeed(Option.none<string>()),
      onSome: (path) =>
        fileSystem.readFileString(path, 'utf-8').pipe(
          Effect.mapError((cause) => new CsMorphologyBuildFailed({ cause, reason: `cannot read ${path}` })),
          Effect.flatMap((text) =>
            text.includes('*/')
              ? Effect.fail(new CsMorphologyBuildFailed({ reason: 'notice must not contain */' }))
              : Effect.succeed(Option.some(text)),
          ),
        ),
    });
    const sources = input.withoutSeed ? files : [CS_SEED_SOURCE, ...files];
    const labels = input.withoutSeed ? paths : [SEED_LABEL, ...paths];
    // The conversion reads its own result back with the runtime loader, so nothing is written that would not load.
    const data = yield* buildCsLexiconData({ coverage, sourceDate: input.sourceDate, sources }).pipe(
      Effect.mapError(
        (cause) =>
          new CsMorphologyBuildFailed({
            cause,
            reason: [
              'invalid lexicon source:',
              cause.code,
              ...(cause.line === undefined ? [] : ['at line', cause.line]),
              ...(cause.source === undefined ? [] : ['of', labels[cause.source] ?? cause.source]),
            ].join(' '),
          }),
      ),
    );
    // A full lexicon is a general source: the seed, alone or with a supplement, never reports `full`.
    if (coverage === 'full') {
      const general = Option.isSome(input.source) ? files.slice(0, 1) : [];
      yield* buildCsLexiconData({ coverage, sourceDate: input.sourceDate, sources: general }).pipe(
        Effect.mapError((cause) => new CsMorphologyBuildFailed({ cause, reason: FULL_NEEDS_SOURCE })),
      );
    }
    const noticeText = Option.getOrUndefined(notice);
    if (input.out.endsWith('.json')) {
      const read = readCsLexicon(data);
      const lexicon = yield* read.kind === 'loaded'
        ? Effect.succeed(read.lexicon)
        : Effect.fail(new CsMorphologyBuildFailed({ reason: `invalid lexicon data: ${read.code}` }));
      const noticeLines = noticeText === undefined ? [] : noticeText.trimEnd().split('\n');
      const { metadata, pack } = packCsLexicon(data, lexicon.coverage, noticeLines);
      const metaOut = `${input.out.slice(0, -'.json'.length)}-meta.ts`;
      yield* fileSystem
        .writeFileString(input.out, renderCsLexiconPack(pack))
        .pipe(Effect.mapError((cause) => new CsMorphologyBuildFailed({ cause, reason: `cannot write ${input.out}` })));
      yield* fileSystem
        .writeFileString(metaOut, renderCsLexiconMetadataModule(metadata, slot, nodePath.basename(input.out)))
        .pipe(Effect.mapError((cause) => new CsMorphologyBuildFailed({ cause, reason: `cannot write ${metaOut}` })));
      yield* Console.log(
        `${input.out}: ${metadata.lexemes} lexemes, ${metadata.foldedForms} forms, data version ${metadata.dataVersion}`,
      );
    } else {
      yield* fileSystem
        .writeFileString(input.out, renderCsLexiconDataModule(data, slot, noticeText))
        .pipe(Effect.mapError((cause) => new CsMorphologyBuildFailed({ cause, reason: `cannot write ${input.out}` })));
      yield* Console.log(`${input.out}: ${data.lexemes.length} lexemes, data version ${data.dataVersion}`);
    }
  },
);
export const buildCsMorphologyCommand = Command.make(
  'build-cs-morphology',
  {
    coverage: Flag.String('coverage'),
    notice: Flag.String('notice').pipe(Flag.optional),
    out: Flag.String('out'),
    slot: Flag.String('slot').pipe(Flag.withDefault('1')),
    source: Flag.String('source').pipe(Flag.optional),
    sourceDate: Flag.String('source-date'),
    supplement: Flag.String('supplement').pipe(Flag.optional),
    withoutSeed: Flag.Boolean('without-seed').pipe(Flag.withDefault(false)),
  },
  buildCsMorphology,
);

const [, invokedPath] = process.argv;
if (invokedPath !== undefined && import.meta.url === pathToFileURL(invokedPath).href) {
  const mainLayer = buildCsMorphologyCommand.pipe(
    Command.run({ version: '1.0.0' }),
    Layer.effectDiscard,
    Layer.provide(NodeServices.layer),
  );
  const program = mainLayer.pipe(Layer.build, Effect.scoped, Effect.asVoid);
  NodeRuntime.runMain(program);
}
