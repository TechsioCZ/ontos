import { sha256 } from '@noble/hashes/sha2.js';
import { Duration, Effect, Option, Result, Schema } from 'effect';
import { Base64, Hex } from 'effect/encoding';

import { CsLexiconDataSchema, readCsLexicon } from './cs-lexicon.ts';
import type { CsLexiconRead, CsLexiconVersion } from './cs-lexicon.ts';

export interface CsLexiconMetadata extends CsLexiconVersion {
  readonly contentSha256: string;
  readonly foldedForms: number;
  readonly lexemes: number;
}

const CsLexiconPackSchema = Schema.Struct({
  codec: Schema.Literal('deflate-raw-base64'),
  dataVersion: Schema.String,
  notice: Schema.Array(Schema.String),
  payload: Schema.String,
});
export type CsLexiconPack = typeof CsLexiconPackSchema.Type;

const decodeCsLexiconData = Schema.decodeUnknownOption(Schema.fromJsonString(CsLexiconDataSchema));

type UnparsedCsLexiconPack = typeof Schema.Unknown.Type;

const unreadable = (code: 'data' | 'data-version'): CsLexiconRead => ({ code, kind: 'invalid' });

/** Raw DEFLATE (RFC 1951) through the web DecompressionStream, which Node, workerd and browsers provide without an import. */
const inflateRaw = (bytes: Uint8Array<ArrayBuffer>): Response =>
  new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw')));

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
  const compressed = Base64.decode(input.payload);
  if (Result.isFailure(compressed)) {
    return unreadable('data');
  }
  const inflated = yield* Effect.try({
    catch: (cause) => ({ cause, code: 'data' as const }),
    try: () => inflateRaw(new Uint8Array(compressed.success)),
  }).pipe(
    Effect.flatMap((response) =>
      Effect.tryPromise({
        catch: (cause) => ({ cause, code: 'data' as const }),
        try: response.arrayBuffer.bind(response),
      }).pipe(
        Effect.timeoutOrElse({
          duration: Duration.seconds(30),
          orElse: () => Effect.fail({ cause: 'inflate timed out', code: 'data' as const }),
        }),
      ),
    ),
    Effect.map((buffer) => new Uint8Array(buffer)),
    Effect.result,
  );
  if (Result.isFailure(inflated)) {
    return unreadable(inflated.failure.code);
  }
  if (Hex.encode(sha256(inflated.success)) !== metadata.contentSha256) {
    return unreadable('data');
  }
  const parsed = decodeCsLexiconData(new TextDecoder().decode(inflated.success));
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
