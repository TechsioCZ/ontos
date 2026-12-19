import { Buffer } from 'node:buffer';
import { brotliCompressSync, brotliDecompressSync, constants } from 'node:zlib';

import { sha256 } from '@noble/hashes/sha2.js';
import { utf8ToBytes } from '@noble/hashes/utils.js';
import { Effect, Option, Result, Schema } from 'effect';
import { Hex } from 'effect/encoding';

import { CsLexiconDataSchema, readCsLexicon } from './cs-lexicon.ts';
import type { CsLexiconCoverage, CsLexiconData, CsLexiconRead, CsLexiconVersion } from './cs-lexicon.ts';

export interface CsLexiconMetadata extends CsLexiconVersion {
  readonly contentSha256: string;
  readonly foldedForms: number;
  readonly lexemes: number;
}

const CsLexiconPackSchema = Schema.Struct({
  codec: Schema.Literal('brotli-base64'),
  dataVersion: Schema.String,
  notice: Schema.Array(Schema.String),
  payload: Schema.String,
});
export type CsLexiconPack = typeof CsLexiconPackSchema.Type;

interface PackedCsLexicon {
  readonly metadata: CsLexiconMetadata;
  readonly pack: CsLexiconPack;
}

const encodeCsLexiconData = Schema.encodeResult(Schema.fromJsonString(CsLexiconDataSchema));
const decodeCsLexiconData = Schema.decodeUnknownOption(Schema.fromJsonString(CsLexiconDataSchema));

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

type UnparsedCsLexiconPack = typeof Schema.Unknown.Type;

const unreadable = (code: 'data' | 'data-version'): CsLexiconRead => ({ code, kind: 'invalid' });

/**
 * Unpacks the bundled lexicon data file and validates it against its generated metadata.
 * The unpack is an effect so that hosts can decompress with web streams. The bundled data is
 * unpacked and validated by the runtime loader; any mismatch reads as unreadable and is never
 * partly served.
 */
export const unpackCsLexicon = Effect.fn('CoreSearch.morphology.unpackCsLexicon')(function* unpackCsLexicon(
  input: UnparsedCsLexiconPack,
  metadata: CsLexiconMetadata,
) {
  if (!Schema.is(CsLexiconPackSchema)(input)) {
    return unreadable('data');
  }
  if (input.dataVersion !== metadata.dataVersion) {
    return unreadable('data-version');
  }
  const decompressed = yield* Effect.try({
    catch: (cause) => ({ cause, code: 'data' as const }),
    try: () => brotliDecompressSync(Buffer.from(input.payload, 'base64')),
  }).pipe(Effect.result);
  if (Result.isFailure(decompressed)) {
    return unreadable(decompressed.failure.code);
  }
  if (Hex.encode(sha256(decompressed.success)) !== metadata.contentSha256) {
    return unreadable('data');
  }
  const parsed = decodeCsLexiconData(decompressed.success.toString('utf-8'));
  if (Option.isNone(parsed)) {
    return unreadable('data');
  }
  const read = readCsLexicon(parsed.value);
  if (read.kind !== 'loaded') {
    return read;
  }
  const { lexicon } = read;
  if (
    lexicon.coverage.kind !== metadata.coverage ||
    lexicon.coverage.lexemes !== metadata.lexemes ||
    lexicon.coverage.foldedForms !== metadata.foldedForms ||
    lexicon.identity.dictionaryVersion !== metadata.dataVersion ||
    parsed.value.formatVersion !== metadata.formatVersion
  ) {
    return unreadable('data-version');
  }
  return read;
});
